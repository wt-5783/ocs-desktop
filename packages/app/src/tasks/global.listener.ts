import { createWindow } from '../window';
import { app, BrowserWindow } from 'electron';
import { existsSync, statSync } from 'fs';
import { sendToRenderer } from '../ipc/events';

export function globalListenerRegister(win: BrowserWindow) {
	app.on('second-instance', (e, argv) => {
		if (win && !win.isDestroyed()) {
			if (win.isMinimized()) {
				win.restore();
			}
			if (!win.isVisible()) {
				win.show();
			}
			win.focus();
			const file = getFileInArguments([...argv]);
			if (file || process.platform === 'win32') {
				sendToRenderer(win.webContents, 'open-file', file);
			}
		}
	});

	app.on('activate', () => {
		if (BrowserWindow.getAllWindows().length === 0) {
			createWindow();
		}
	});
}

/**
 *
 * 获取命令行参数中的url信息
 * @param {string[]} argv
 * @returns
 */
export function getFileInArguments(argv: any[]) {
	argv.shift();
	for (const arg of argv) {
		if (!arg.startsWith('-')) {
			if (existsSync(arg) && statSync(arg).isFile()) {
				return arg;
			}
		}
	}
}
