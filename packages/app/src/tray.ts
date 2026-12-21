import { app, BrowserWindow, Menu, Notification, Tray, nativeImage, NativeImage } from 'electron';
import fs from 'fs';
import path from 'path';
import { getProjectPath } from './utils';
import { sendToRenderer } from './ipc/events';

let tray: Tray | null = null;
let mainWindow: BrowserWindow | null = null;

/** 本次会话是否已展示过「最小化到托盘」气泡提示（避免反复打扰） */
let balloonShown = false;

/**
 * 是否正在「程序化退出」（由 quitApp / before-quit 置位）。
 *
 * 用于区分「用户点击窗口关闭按钮」与「应用真正退出」：
 * - 用户点关闭按钮：未置位，交由渲染层按「后台运行」开关决定隐藏到托盘或退出。
 * - 程序化退出（重置/导入/托盘退出/重启/关机）：置位，绕过「隐藏到托盘」逻辑，走完整退出流程。
 * 退出被用户取消（拒绝关闭浏览器）时由 cancelQuit 复位。
 */
let isQuitting = false;

/** 从磁盘或 asar 读取 PNG 为 NativeImage，规避 Linux 下部分路径加载兼容问题 */
function loadPngFromPath(filePath: string): NativeImage {
	try {
		if (!fs.existsSync(filePath)) return nativeImage.createEmpty();
		return nativeImage.createFromBuffer(fs.readFileSync(filePath));
	} catch {
		return nativeImage.createEmpty();
	}
}

/**
 * 构建跨平台托盘图标。
 *
 * - Linux（StatusNotifierItem / IconPixmap）：传递单张高分 RGBA PNG，避免多次
 *   addRepresentation 传入不同 DIP 尺寸导致 Chromium ImageSkia / SNI 托盘图标异常。
 * - macOS：固定 22pt（1x/2x），避免大图撑爆菜单栏。
 * - Windows：保留多尺寸 representation。
 */
function createTrayIcon(): NativeImage {
	// 打包后 CWD 是安装目录而非应用目录，path.resolve('./public') 会解析不到图标
	// （表现为托盘空图标有占位）；统一经 getProjectPath() 定位（打包态指向 asar 内）
	const projectRoot = getProjectPath();
	const dir = path.join(projectRoot, 'public', 'icons');
	if (process.platform === 'linux') {
		for (const candidate of [
			path.join(dir, '64.png'),
			path.join(dir, '48.png'),
			path.join(dir, '128.png'),
			path.join(dir, '32.png'),
			path.join(dir, '256.png'),
			path.join(projectRoot, 'public', 'favicon.png')
		]) {
			const icon = loadPngFromPath(candidate);
			if (!icon.isEmpty()) return icon;
		}
		return nativeImage.createEmpty();
	}

	const img = nativeImage.createEmpty();
	if (process.platform === 'darwin') {
		const rep1 = nativeImage.createFromPath(path.join(dir, '22.png'));
		const rep2 = nativeImage.createFromPath(path.join(dir, '44.png'));
		if (!rep1.isEmpty()) img.addRepresentation({ scaleFactor: 1, width: 22, height: 22, buffer: rep1.toPNG() });
		if (!rep2.isEmpty()) img.addRepresentation({ scaleFactor: 2, width: 22, height: 22, buffer: rep2.toPNG() });
	} else {
		// Windows 托盘 16px（随 DPI 缩放）
		for (const size of [16, 22, 24, 32, 48]) {
			const rep = nativeImage.createFromPath(path.join(dir, `${size}.png`));
			if (!rep.isEmpty()) {
				img.addRepresentation({ scaleFactor: 1, width: size, height: size, buffer: rep.toPNG() });
			}
			const rep2x = nativeImage.createFromPath(path.join(dir, `${size * 2}.png`));
			if (!rep2x.isEmpty()) {
				img.addRepresentation({ scaleFactor: 2, width: size, height: size, buffer: rep2x.toPNG() });
			}
		}
	}
	if (img.isEmpty()) {
		// 回退：兼容旧资源
		const ico = nativeImage.createFromPath(path.join(projectRoot, 'public', 'favicon.ico'));
		return ico.isEmpty() ? loadPngFromPath(path.join(projectRoot, 'public', 'favicon.png')) : ico;
	}
	return img;
}

/** 绑定主窗口引用，保证未提前创建托盘时 hideToTray/showMainWindow 也能生效 */
export function bindTrayWindow(win: BrowserWindow) {
	mainWindow = win;
}

/**
 * 创建系统托盘（幂等：托盘已存在且未销毁时不重复创建）。
 *
 * 托盘提供「显示主窗口」「隐藏到托盘」「退出」菜单项；
 * 左键单击托盘图标在显示与隐藏之间切换，配合 `hideToTray()` 实现后台运行。
 */
export function createTray(win?: BrowserWindow) {
	if (win) {
		mainWindow = win;
	}
	if (tray && !tray.isDestroyed()) {
		return;
	}
	tray = new Tray(createTrayIcon());
	tray.setToolTip('OCS Desktop');

	const menu = Menu.buildFromTemplate([
		{ label: '显示主窗口', click: () => showMainWindow() },
		{ label: '隐藏到托盘', click: () => hideToTray() },
		{ type: 'separator' },
		{ label: '退出', click: () => quitFromTray() }
	]);
	tray.setContextMenu(menu);

	// 左键单击托盘图标：可见时隐藏到托盘，隐藏/最小化时恢复显示
	tray.on('click', () => {
		if (!mainWindow || mainWindow.isDestroyed()) return;
		if (mainWindow.isVisible() && !mainWindow.isMinimized()) {
			hideToTray();
		} else {
			showMainWindow();
		}
	});
}

/** 显示并聚焦主窗口（从托盘恢复） */
export function showMainWindow() {
	if (!mainWindow || mainWindow.isDestroyed()) return;
	if (mainWindow.isMinimized()) mainWindow.restore();
	if (!mainWindow.isVisible()) mainWindow.show();
	mainWindow.focus();
}

/**
 * 隐藏到系统托盘（用户点击关闭按钮且开启后台运行，或在关闭确认弹窗中选择「后台运行」时调用）。
 *
 * 仅隐藏主窗口，不关闭浏览器、不退出应用，浏览器与自动化任务保持后台运行。
 * 调用前确保系统托盘已创建，避免隐藏后无托盘入口。
 */
export function hideToTray() {
	if (!mainWindow || mainWindow.isDestroyed()) return;
	createTray(mainWindow);
	mainWindow.hide();
	if (!balloonShown) {
		const message =
			'正在后台运行，已最小化到系统托盘，浏览器与自动化任务保持运行。点击托盘图标可重新打开；右键选择「退出」可完全关闭。';
		if (tray && process.platform === 'win32') {
			balloonShown = true;
			tray.displayBalloon({
				// 高分辨率 PNG（256px）：favicon.ico 为小尺寸图标，气泡放大显示会模糊；
				// 路径经 getProjectPath 定位（打包后 CWD 非应用目录，相对路径会解析失败）
				icon: nativeImage.createFromPath(path.join(getProjectPath(), 'public', 'icons', '256.png')),
				title: 'OCS Desktop',
				content: message
			});
		} else if (process.platform === 'linux' && Notification.isSupported()) {
			balloonShown = true;
			const icon = loadPngFromPath(path.join(getProjectPath(), 'public', 'icons', '256.png'));
			new Notification({
				title: 'OCS Desktop',
				body: message,
				icon: icon.isEmpty() ? undefined : icon
			}).show();
		}
	}
}

/** 是否正在程序化退出 */
export function isAppQuitting() {
	return isQuitting;
}

/**
 * 程序化退出应用：置位 isQuitting 后调用 app.exit。
 *
 * 必须通过本方法（而非直接 `app.exit`）触发退出，使 `window.on('close')` 走完整退出流程
 * （关闭浏览器 + 保存数据），而非「隐藏到托盘」。
 */
export function quitApp(code = 0) {
	isQuitting = true;
	app.exit(code);
}

/** 取消程序化退出（用户在「还有浏览器正在运行」弹窗中拒绝关闭时调用），复位 isQuitting */
export function cancelQuit() {
	isQuitting = false;
}

/** 销毁托盘图标（即将退出时调用，避免 Windows 上残留图标） */
export function destroyTray() {
	if (tray && !tray.isDestroyed()) {
		tray.destroy();
	}
	tray = null;
}

/**
 * 从托盘完全退出应用。
 *
 * 先显示主窗口（以便渲染层弹出「还有浏览器正在运行」确认弹窗），
 * 再通过 `quit` 事件交给渲染层执行完整的退出流程（关闭浏览器 + 保存数据 + 退出），
 * 从而绕过 `close` 事件中的「隐藏到托盘」逻辑。
 */
function quitFromTray() {
	showMainWindow();
	if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
		sendToRenderer(mainWindow.webContents, 'quit');
	}
}

// app.quit（重启 / 系统关机）路径会触发 before-quit，置位程序化退出标记以绕过「隐藏到托盘」
app.on('before-quit', () => {
	isQuitting = true;
});
