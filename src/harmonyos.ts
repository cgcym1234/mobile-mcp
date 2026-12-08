import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { ActionableError, Button, ForegroundApp, InstalledApp, LaunchAppOptions, Orientation, Robot, ScreenElement, ScreenElementRect, ScreenSize, SwipeDirection } from "./robot";
import { validatePackageName, rejectLaunchArgumentsAndEnvironment } from "./utils";

// The same hdc binary ships with DevEco Studio and with the HarmonyOS
// Command Line Tools, and lands in wildly different places depending on
// which one installed it. Try what we know, then hope for the best.
const getHdcPath = (): string => {
	const exeName = process.platform === "win32" ? "hdc.exe" : "hdc";
	const candidates: string[] = [];

	if (process.env.HDC_HOME) {
		candidates.push(path.join(process.env.HDC_HOME, exeName));
	}
	if (process.env.PHONE_HARNESS_HDC) {
		candidates.push(process.env.PHONE_HARNESS_HDC);
	}
	if (process.env.DEVECO_SDK_HOME) {
		candidates.push(path.join(process.env.DEVECO_SDK_HOME, "default", "openharmony", "toolchains", exeName));
	}
	if (process.platform === "darwin" && process.env.HOME) {
		candidates.push(
			path.join(process.env.HOME, "command-line-tools", "sdk", "default", "openharmony", "toolchains", exeName),
			"/Applications/DevEco-Studio.app/Contents/sdk/default/openharmony/toolchains/" + exeName,
		);
	}

	for (const candidate of candidates) {
		const expanded = candidate.startsWith("~") ? path.join(os.homedir(), candidate.slice(1)) : candidate;
		if (fs.existsSync(expanded)) {
			return expanded;
		}
	}

	// fallthrough, hope for the best
	return exeName;
};

// OpenHarmony key codes uitest accepts as numbers. Back, Home and Power are
// named keys and go by name. 2017/2018 are VOLUME_UP/DOWN, 2012-2016 the
// dpad, 2054 enter — the same codes @ohos.multimodalInput.keyCode publishes.
const BUTTON_MAP: Partial<Record<Button, string>> = {
	"BACK": "Back",
	"HOME": "Home",
	"VOLUME_UP": "2017",
	"VOLUME_DOWN": "2018",
	"ENTER": "2054",
	"DPAD_CENTER": "2016",
	"DPAD_UP": "2012",
	"DPAD_DOWN": "2013",
	"DPAD_LEFT": "2014",
	"DPAD_RIGHT": "2015",
};

// uitest holds the accessibility service exclusively: DevEco Testing's
// UIViewer holding it makes dumpLayout fail with a cryptic error, so surface
// a hint instead of the raw failure.
const wrapDumpError = (error: unknown): ActionableError => {
	const message = error instanceof Error ? error.message : String(error);
	return new ActionableError(
		`Failed to dump the UI layout: ${message}. Another accessibility client (DevEco Testing, UIViewer) may hold the service; close it and retry.`);
};

const TIMEOUT = 30000;
const MAX_BUFFER_SIZE = 1024 * 1024 * 8;
const REMOTE_LAYOUT = "/data/local/tmp/mobile-mcp-layout.json";
const REMOTE_SHOT = "/data/local/tmp/mobile-mcp-shot.jpeg";

interface LayoutNodeAttributes {
	type?: string;
	text?: string;
	description?: string;
	id?: string;
	accessibilityId?: string;
	clickable?: string;
	scrollable?: string;
	bounds?: string;
	bundleName?: string;
	abilityName?: string;
	visible?: string;
}

interface LayoutNode {
	attributes?: LayoutNodeAttributes;
	children?: LayoutNode[];
}

const escapeShellText = (text: string): string => {
	// escape all shell special characters that could be used for injection;
	// the same set android.ts escapes, for the same reason
	return text.replace(/[\\'"` \t\n\r|&;()<>{}[\]$*?#~]/g, "\\$&");
};

export class HarmonyOsRobot implements Robot {

	// refs handed out by the latest getElementsOnScreen, "@eN" -> element
	private lastElements = new Map<string, ScreenElement>();
	private lastRefCounter = 0;

	public constructor(private deviceId: string) {
	}

	public hdc(...args: string[]): Buffer {
		return execFileSync(getHdcPath(), ["-t", this.deviceId, ...args], {
			maxBuffer: MAX_BUFFER_SIZE,
			timeout: TIMEOUT,
		});
	}

	public shell(command: string): string {
		return this.hdc("shell", command).toString();
	}

	public async getScreenSize(): Promise<ScreenSize> {
		const dump = this.shell("hidumper -s RenderService -a screen");
		const match = dump.match(/render resolution=(\d+)x(\d+)/);
		if (!match) {
			throw new ActionableError("Failed to get screen size from hidumper");
		}

		let scale = 1;
		try {
			const density = this.shell("param get const.product.screen.density").trim();
			if (density && /^\d+$/.test(density)) {
				scale = +density / 160;
			}
		} catch {
			// param may not exist on older images; scale 1 is fine
		}

		return { width: +match[1], height: +match[2], scale };
	}

	public async listApps(): Promise<InstalledApp[]> {
		return this.shell("bm dump -a")
			.split("\n")
			.map(line => line.trim())
			.filter(line => line && !line.startsWith("["))
			.map(packageName => ({ packageName, appName: packageName }));
	}

	private mainAbility(bundleName: string): string {
		const dump = this.shell(`bm dump -n ${escapeShellText(bundleName)}`);
		const abilitiesIndex = dump.indexOf('"abilities"');
		if (abilitiesIndex >= 0) {
			const match = dump.slice(abilitiesIndex).match(/"name"\s*:\s*"([^"]+)"/);
			if (match) {
				return match[1];
			}
		}

		return "EntryAbility";
	}

	public async launchApp(packageName: string, options: LaunchAppOptions = {}): Promise<void> {
		validatePackageName(packageName);
		rejectLaunchArgumentsAndEnvironment(options);
		const ability = this.mainAbility(packageName);
		const output = this.shell(`aa start -b ${escapeShellText(packageName)} -a ${escapeShellText(ability)}`).trim();
		if (!output.toLowerCase().includes("success")) {
			throw new ActionableError(`Failed launching app "${packageName}": ${output}`);
		}
	}

	public async terminateApp(packageName: string): Promise<void> {
		validatePackageName(packageName);
		this.shell(`aa force-stop ${escapeShellText(packageName)}`);
	}

	public async installApp(path: string): Promise<void> {
		try {
			const output = this.hdc("install", "-r", path).toString().trim();
			if (!output.toLowerCase().includes("success")) {
				throw new ActionableError(output);
			}
		} catch (error: any) {
			const output = error.stdout ? error.stdout.toString() : "";
			const stderr = error.stderr ? error.stderr.toString() : "";
			throw new ActionableError((output + stderr).trim() || error.message);
		}
	}

	public async uninstallApp(bundleId: string): Promise<void> {
		try {
			const output = this.hdc("uninstall", bundleId).toString().trim();
			if (!output.toLowerCase().includes("success")) {
				throw new ActionableError(output);
			}
		} catch (error: any) {
			const output = error.stdout ? error.stdout.toString() : "";
			const stderr = error.stderr ? error.stderr.toString() : "";
			throw new ActionableError((output + stderr).trim() || error.message);
		}
	}

	public async openUrl(url: string): Promise<void> {
		const output = this.shell(`aa start -U ${escapeShellText(url)}`).trim();
		if (!output.toLowerCase().includes("success")) {
			throw new ActionableError(`Failed opening ${url}: ${output}`);
		}
	}

	public async getScreenshot(): Promise<Buffer> {
		// snapshot_display only accepts a .jpeg suffix, and `hdc file recv`
		// needs a real local path (no stdout streaming), so land the file in
		// a temp dir and read it back. The server sniffs the JPEG magic and
		// serves it as image/jpeg, so the format is fine.
		this.shell(`snapshot_display -f ${REMOTE_SHOT}`);
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mobile-mcp-ohos-"));
		const localPath = path.join(tmpDir, "shot.jpeg");
		try {
			this.hdc("file", "recv", REMOTE_SHOT, localPath);
			return fs.readFileSync(localPath);
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	}

	public async tap(x: number, y: number): Promise<void> {
		this.shell(`uitest uiInput click ${Math.round(x)} ${Math.round(y)}`);
	}

	public async longPress(x: number, y: number, duration: number): Promise<void> {
		// uiInput longClick has its own fixed duration; honor only the position
		this.shell(`uitest uiInput longClick ${Math.round(x)} ${Math.round(y)}`);
	}

	public async doubleTap(x: number, y: number): Promise<void> {
		this.shell(`uitest uiInput doubleClick ${Math.round(x)} ${Math.round(y)}`);
	}

	public async swipe(direction: SwipeDirection): Promise<void> {
		const screenSize = await this.getScreenSize();
		const centerX = screenSize.width >> 1;

		let x0: number, y0: number, x1: number, y1: number;
		switch (direction) {
			case "up":
				x0 = x1 = centerX;
				y0 = Math.floor(screenSize.height * 0.80);
				y1 = Math.floor(screenSize.height * 0.20);
				break;
			case "down":
				x0 = x1 = centerX;
				y0 = Math.floor(screenSize.height * 0.20);
				y1 = Math.floor(screenSize.height * 0.80);
				break;
			case "left":
				x0 = Math.floor(screenSize.width * 0.80);
				x1 = Math.floor(screenSize.width * 0.20);
				y0 = y1 = Math.floor(screenSize.height * 0.50);
				break;
			case "right":
				x0 = Math.floor(screenSize.width * 0.20);
				x1 = Math.floor(screenSize.width * 0.80);
				y0 = y1 = Math.floor(screenSize.height * 0.50);
				break;
			default:
				throw new ActionableError(`Swipe direction "${direction}" is not supported`);
		}

		this.shell(`uitest uiInput swipe ${x0} ${y0} ${x1} ${y1} 600`);
	}

	public async swipeFromCoordinate(x: number, y: number, direction: SwipeDirection, distance?: number): Promise<void> {
		const screenSize = await this.getScreenSize();

		const defaultDistanceY = Math.floor(screenSize.height * 0.3);
		const defaultDistanceX = Math.floor(screenSize.width * 0.3);
		const swipeDistanceY = distance || defaultDistanceY;
		const swipeDistanceX = distance || defaultDistanceX;

		let x0: number, y0: number, x1: number, y1: number;
		switch (direction) {
			case "up":
				x0 = x1 = x;
				y0 = y;
				y1 = Math.max(0, y - swipeDistanceY);
				break;
			case "down":
				x0 = x1 = x;
				y0 = y;
				y1 = Math.min(screenSize.height, y + swipeDistanceY);
				break;
			case "left":
				x0 = x;
				x1 = Math.max(0, x - swipeDistanceX);
				y0 = y1 = y;
				break;
			case "right":
				x0 = x;
				x1 = Math.min(screenSize.width, x + swipeDistanceX);
				y0 = y1 = y;
				break;
			default:
				throw new ActionableError(`Swipe direction "${direction}" is not supported`);
		}

		this.shell(`uitest uiInput swipe ${x0} ${y0} ${x1} ${y1} 600`);
	}

	public async drag(from: { x: number; y: number } | { ref: string }, to: { x: number; y: number } | { ref: string }, hold?: number): Promise<void> {
		const fromPoint = await this.resolveGesturePoint(from);
		const toPoint = await this.resolveGesturePoint(to);
		this.shell(`uitest uiInput drag ${Math.round(fromPoint.x)} ${Math.round(fromPoint.y)} ${Math.round(toPoint.x)} ${Math.round(toPoint.y)} 600`);
	}

	private async resolveGesturePoint(point: { x: number; y: number } | { ref: string }): Promise<{ x: number; y: number }> {
		if ("x" in point) {
			return point;
		}

		const element = this.lastElements.get(point.ref);
		if (!element) {
			throw new ActionableError(`Unknown element ref ${point.ref}; call mobile_list_elements_on_screen again`);
		}

		return {
			x: element.rect.x + element.rect.width / 2,
			y: element.rect.y + element.rect.height / 2,
		};
	}

	public async tapByRef(ref: string): Promise<void> {
		const point = await this.resolveGesturePoint({ ref });
		await this.tap(point.x, point.y);
	}

	public async doubleTapByRef(ref: string): Promise<void> {
		const point = await this.resolveGesturePoint({ ref });
		await this.doubleTap(point.x, point.y);
	}

	public async longPressByRef(ref: string, duration: number): Promise<void> {
		const point = await this.resolveGesturePoint({ ref });
		await this.longPress(point.x, point.y, duration);
	}

	public async sendKeys(text: string): Promise<void> {
		if (text === "") {
			return;
		}

		// uiInput text supports Unicode (unlike adb), so no keyboard workaround
		// is needed; newlines and backspaces go as key events, like android.ts
		const lines = text.split("\n");
		for (let i = 0; i < lines.length; i++) {
			if (i > 0) {
				this.shell("uitest uiInput keyEvent 2054");
			}
			const parts = lines[i].split("\b");
			for (let j = 0; j < parts.length; j++) {
				if (j > 0) {
					this.shell("uitest uiInput keyEvent 2055");
				}
				if (parts[j]) {
					this.shell(`uitest uiInput text ${escapeShellText(parts[j])}`);
				}
			}
		}
	}

	public async pressButton(button: Button): Promise<void> {
		const mapped = BUTTON_MAP[button];
		if (!mapped) {
			throw new ActionableError(`Button "${button}" is not supported`);
		}

		this.shell(`uitest uiInput keyEvent ${mapped}`);
	}

	public async getElementsOnScreen(): Promise<ScreenElement[]> {
		const root = await this.getLayoutRoot();
		const elements: ScreenElement[] = [];

		const walk = (node: LayoutNode): void => {
			const attributes = node.attributes || {};
			const visible = (attributes.visible || "true").toLowerCase() !== "false";
			const rect = this.getScreenElementRect(attributes);
			// dumpLayout's `id` is mostly a runtime component number ("398",
			// "session13"), noise for a model; accessibilityId is the meaningful one
			const id = attributes.accessibilityId
				|| (attributes.id && /\D/.test(attributes.id) && !attributes.id.startsWith("session") ? attributes.id : undefined)
				|| undefined;
			const hasContent = Boolean(attributes.text || attributes.description || id);
			const interactive = attributes.clickable === "true" || attributes.scrollable === "true";

			if (visible && (hasContent || interactive) && rect.width > 0 && rect.height > 0) {
				const element: ScreenElement = {
					type: attributes.type || "Node",
					text: attributes.text || undefined,
					label: attributes.description || undefined,
					identifier: id,
					rect,
					enabled: true,
				};

				this.lastRefCounter += 1;
				element.ref = `@e${this.lastRefCounter}`;
				this.lastElements.set(element.ref, element);
				elements.push(element);
			}

			for (const child of node.children || []) {
				walk(child);
			}
		};

		this.lastElements.clear();
		this.lastRefCounter = 0;
		walk(root);
		return elements;
	}

	public async getForegroundApp(): Promise<ForegroundApp> {
		const root = await this.getLayoutRoot();
		const withBundle = (node: LayoutNode): LayoutNodeAttributes | undefined => {
			const attributes = node.attributes || {};
			if (attributes.bundleName) {
				return attributes;
			}
			for (const child of node.children || []) {
				const found = withBundle(child);
				if (found) {
					return found;
				}
			}
			return undefined;
		};

		const attributes = withBundle(root);
		if (!attributes?.bundleName) {
			throw new ActionableError("Could not determine the foreground app from the layout dump");
		}

		return {
			packageName: attributes.bundleName,
			appName: attributes.bundleName,
			activity: attributes.abilityName,
		};
	}

	private async getLayoutRoot(): Promise<LayoutNode> {
		let lastError: unknown;
		for (let tries = 0; tries < 5; tries++) {
			try {
				this.shell(`uitest dumpLayout -p ${REMOTE_LAYOUT}`);
				const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mobile-mcp-ohos-"));
				const localPath = path.join(tmpDir, "layout.json");
				try {
					this.hdc("file", "recv", REMOTE_LAYOUT, localPath);
					return JSON.parse(fs.readFileSync(localPath, "utf-8")) as LayoutNode;
				} finally {
					fs.rmSync(tmpDir, { recursive: true, force: true });
				}
			} catch (error) {
				lastError = error;
			}
		}

		throw wrapDumpError(lastError);
	}

	private getScreenElementRect(attributes: LayoutNodeAttributes): ScreenElementRect {
		const bounds = String(attributes.bounds || "");
		const match = bounds.match(/^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/);
		if (!match) {
			return { x: 0, y: 0, width: 0, height: 0 };
		}

		const [, left, top, right, bottom] = match.map(Number);
		return { x: left, y: top, width: right - left, height: bottom - top };
	}

	public async getOrientation(): Promise<Orientation> {
		const screenSize = await this.getScreenSize();
		return screenSize.width > screenSize.height ? "landscape" : "portrait";
	}

	public async setOrientation(orientation: Orientation): Promise<void> {
		throw new ActionableError(`Setting orientation is not supported on HarmonyOS yet (wanted ${orientation})`);
	}
}

export interface HarmonyOsDevice {
	deviceId: string;
	deviceType: "real" | "emulator";
}

export class HarmonyOsDeviceManager {

	private hdcOutput(...args: string[]): string {
		return execFileSync(getHdcPath(), args, { timeout: TIMEOUT }).toString();
	}

	private connectedSerials(): string[] {
		try {
			const output = this.hdcOutput("list", "targets", "-v");
			const serials: string[] = [];
			for (const line of output.split("\n")) {
				const parts = line.trim().split(/\s+/);
				if (parts.length >= 3 && parts[2].toLowerCase() === "connected") {
					serials.push(parts[0]);
				}
			}
			return serials;
		} catch (error) {
			// hdc not installed is a normal state on a Mac without DevEco
			return [];
		}
	}

	public getConnectedDevices(): HarmonyOsDevice[] {
		return this.connectedSerials().map(deviceId => ({
			deviceId,
			deviceType: deviceId.startsWith("127.0.0.1:") ? "emulator" : "real",
		}));
	}

	public getConnectedDevicesWithDetails(): Array<HarmonyOsDevice & { version: string, name: string }> {
		return this.getConnectedDevices().map(device => {
			let name = device.deviceId;
			let version = "unknown";
			try {
				const robot = new HarmonyOsRobot(device.deviceId);
				name = robot.shell("param get const.product.model").trim() || name;
				version = robot.shell("param get const.ohos.apiversion").trim() || version;
			} catch {
				// keep the serial as the name
			}
			return { ...device, name, version };
		});
	}
}
