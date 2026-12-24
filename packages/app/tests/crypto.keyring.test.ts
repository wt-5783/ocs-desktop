import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const mocks = vi.hoisted(() => ({
	userDataDir: '',
	ssAvailable: true,
	selectedBackend: 'basic_text' as 'unknown' | 'basic_text' | 'gnome_libsecret' | 'kwallet' | 'kwallet5' | 'kwallet6',
	blobPrefix: 'v11',
	shouldReEncrypt: false
}));

vi.mock('electron', () => ({
	app: {
		getPath: () => mocks.userDataDir,
		whenReady: async () => undefined
	},
	safeStorage: {
		isAsyncEncryptionAvailable: async () => mocks.ssAvailable,
		getSelectedStorageBackend: () => mocks.selectedBackend,
		encryptStringAsync: async (hex: string) => Buffer.from(mocks.blobPrefix + ':' + hex),
		decryptStringAsync: async (buf: Buffer) => ({
			result: buf.toString().replace(/^v\d\d:/, ''),
			shouldReEncrypt: mocks.shouldReEncrypt
		}),
		decryptString: (buf: Buffer) => buf.toString()
	}
}));

vi.mock('keytar', () => ({
	default: {
		getPassword: vi.fn(async () => null),
		setPassword: vi.fn(async () => undefined)
	}
}));

vi.mock('../src/logger', () => ({
	Logger: () => ({ info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined })
}));

async function loadCrypto() {
	vi.resetModules();
	return await import('../src/crypto');
}

beforeEach(() => {
	mocks.userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocs-keyring-test-'));
	mocks.ssAvailable = true;
	mocks.selectedBackend = 'basic_text';
	mocks.blobPrefix = 'v11';
	mocks.shouldReEncrypt = false;
});

describe('Linux keyring backend detection (os_crypt_async v11 vs basic_text)', () => {
	it('returns gnome_libsecret when sync backend misreports basic_text on custom Wayland desktop but ocs.key uses v11', async () => {
		const mod = await loadCrypto();
		await mod.initCrypto();

		expect(mod.isCryptoReady()).toBe(true);
		expect(mod.getStorageBackend()).toBe(process.platform === 'linux' ? 'gnome_libsecret' : undefined);
	});

	it('preserves gnome_libsecret detection on restart when loading existing v11 ocs.key', async () => {
		const first = await loadCrypto();
		await first.initCrypto();

		const second = await loadCrypto();
		await second.initCrypto();

		expect(second.getStorageBackend()).toBe(process.platform === 'linux' ? 'gnome_libsecret' : undefined);
	});

	it('still reports basic_text when ocs.key is wrapped with v10 (peanuts fallback)', async () => {
		mocks.blobPrefix = 'v10';
		const mod = await loadCrypto();
		await mod.initCrypto();

		expect(mod.getStorageBackend()).toBe(process.platform === 'linux' ? 'basic_text' : undefined);
	});

	it('still reports basic_text when async safeStorage is unavailable and ocs.key falls back to plaintext', async () => {
		mocks.ssAvailable = false;
		const mod = await loadCrypto();
		await mod.initCrypto();

		const content = fs.readFileSync(path.join(mocks.userDataDir, 'ocs.key'), 'utf-8');
		expect(content.startsWith('v1:plain:')).toBe(true);
		expect(mod.getStorageBackend()).toBe(process.platform === 'linux' ? 'basic_text' : undefined);
	});

	it('keeps native kwallet6 backend untouched when already detected by Electron', async () => {
		mocks.selectedBackend = 'kwallet6';
		const mod = await loadCrypto();
		await mod.initCrypto();

		expect(mod.getStorageBackend()).toBe(process.platform === 'linux' ? 'kwallet6' : undefined);
	});
});
