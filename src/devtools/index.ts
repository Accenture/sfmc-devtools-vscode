import Mcdev, { type McdevExecutionResult, type McdevUpgradeContext } from "./mcdev";
import { activateLinkProviders, clearConfiguredTypesCache } from "./linkProviders";
import { McdevTreeDataProvider, registerTreeView } from "./treeView";
import { SETTING_LABELS, StatusBarTooltipProvider } from "../editor/statusBarTooltipProvider";
import { ConfigExtension } from "@config";
import { MessagesDevTools, MessagesEditor } from "@messages";
import { EnumsDevTools, EnumsExtension } from "@enums";
import { TDevTools, TEditor, TUtils, VSCode } from "@types";
import { Lib, File, VsceLogger } from "utils";
import { TelemetryReporter, detectEcosystem, type TelemetryValue } from "../telemetry";
import { trackCommandResult } from "../commandTelemetry";
import { McdevVersionTelemetry } from "../mcdevVersionTelemetry";
import { readFileSync } from "node:fs";
import path from "node:path";
import { resolveMcdev, McdevInvocation, McdevSourceSetting } from "./mcdevResolve";
import { mcdevShellCommand } from "./mcdevInvocation";

interface TelemetrySink {
	track(event: string, props?: Record<string, TelemetryValue>): void;
	disposeAsync(): Promise<void>;
}

export type McdevExecute = (
	command: string,
	commandHandler: (streams: TUtils.IOutputLogger) => void,
	parameters: TDevTools.IExecuteParameters,
	cancellationToken?: TUtils.ICancellationToken
) => Promise<McdevExecutionResult>;

export interface DevToolsTelemetryOptions {
	createReporter?: (extensionVersion: string) => TelemetrySink;
	lookupMcdevVersion?: () => Promise<TUtils.ITerminalCommandResult>;
	executeMcdev?: McdevExecute;
}
/**
 * DevTools Extension class
 *
 * @class DevToolsExtension
 * @typedef {DevToolsExtension}
 */
class DevToolsExtension {
	/**
	 * Vscode Editor class instance
	 *
	 * @private
	 * @type {TEditor.VSCodeEditor}
	 */
	private vscodeEditor: TEditor.VSCodeEditor;
	/**
	 * Mcdev class instance
	 *
	 * @private
	 * @type {Mcdev}
	 */
	private mcdev: Mcdev;
	/**
	 * Tooltip provider for the status bar hover overlay.
	 *
	 * @private
	 * @type {StatusBarTooltipProvider}
	 */
	private tooltipProvider: StatusBarTooltipProvider;
	/**
	 * Tree data provider for the Activity Bar explorer.
	 *
	 * @private
	 * @type {McdevTreeDataProvider | undefined}
	 */
	private treeDataProvider: McdevTreeDataProvider | undefined;
	/** Re-entrancy guard for refreshMetadataTypesInBackground. */
	private refreshingMetadataTypes = false;
	/**
	 * Extension context reference for registering tree view and interactive terminals.
	 *
	 * @private
	 * @type {TEditor.IExtensionContext}
	 */
	private extensionContext: TEditor.IExtensionContext;
	/**
	 * Anonymous telemetry reporter (gated by VS Code's global telemetry setting).
	 *
	 * @private
	 * @type {TelemetryReporter | undefined}
	 */
	private telemetryReporter: TelemetrySink | undefined;
	private readonly createTelemetryReporter: (extensionVersion: string) => TelemetrySink;
	private readonly lookupMcdevVersion: () => Promise<TUtils.ITerminalCommandResult>;
	private readonly executeMcdevCommand: McdevExecute;
	private mcdevVersionTelemetry: McdevVersionTelemetry | undefined;

	/**
	 * Creates an instance of DevToolsExtension.
	 *
	 * @constructor
	 * @param {TEditor.IExtensionContext} context - extension context
	 */
	constructor(context: TEditor.IExtensionContext, telemetryOptions: DevToolsTelemetryOptions = {}) {
		this.extensionContext = context;
		this.vscodeEditor = new TEditor.VSCodeEditor(context);
		this.mcdev = new Mcdev(projectPath => this.resolveRuntime(projectPath));
		this.tooltipProvider = new StatusBarTooltipProvider(ConfigExtension.extensionName);
		this.createTelemetryReporter =
			telemetryOptions.createReporter ??
			(extensionVersion =>
				new TelemetryReporter({
					extensionName: "sfmc-devtools",
					extensionVersion
				}));
		this.lookupMcdevVersion =
			telemetryOptions.lookupMcdevVersion ??
			(() => this.mcdev.lookupVersion(this.vscodeEditor.getWorkspace().getWorkspaceFsPath()));
		this.executeMcdevCommand =
			telemetryOptions.executeMcdev ??
			((command, commandHandler, parameters, cancellationToken) =>
				this.mcdev.execute(command, commandHandler, parameters, cancellationToken));
	}

	/** Read resource-scoped source settings on every invocation, not just activation. */
	private resolveRuntime(projectPath: string): McdevInvocation {
		const resource = VSCode.Uri.file(projectPath);
		const settings = VSCode.workspace.getConfiguration(ConfigExtension.extensionName, resource);
		const extensionRoot = this.extensionContext.extensionUri.fsPath;
		let nodeEngine = "";
		try {
			nodeEngine = (
				JSON.parse(readFileSync(path.join(extensionRoot, "dist/mcdev/bundle-metadata.json"), "utf8")) as {
					nodeEngine: string;
				}
			).nodeEngine;
			if (typeof nodeEngine !== "string") nodeEngine = "";
		} catch {
			// Installed sources do not depend on bundle metadata; bundled selection reports the invalid artifact.
		}
		return resolveMcdev({
			source: settings.get<McdevSourceSetting>("mcdevSource", "auto"),
			customPath: settings.get<string>("mcdevPath", ""),
			projectRoot: resource.fsPath,
			bundledCliPath: path.join(extensionRoot, "dist/mcdev/lib/cli.js"),
			bundledNodeEngine: nodeEngine
		});
	}

	/**
	 * Initializes the extension
	 *
	 * @async
	 * @returns {Promise<void>}
	 */
	async init(): Promise<void> {
		// Create the anonymous telemetry reporter, owned by this instance and drained in deactivate()
		this.telemetryReporter = this.createTelemetryReporter(this.vscodeEditor.getContext().getExtensionVersion());

		// Observe configured mode even when no mcdev project is open; never collect the custom path.
		const sourceScopes = (): (VSCode.Uri | undefined)[] =>
			VSCode.workspace.workspaceFolders?.length
				? VSCode.workspace.workspaceFolders.map(folder => folder.uri)
				: [undefined];
		const readSource = (resource?: VSCode.Uri): McdevSourceSetting => {
			const source = VSCode.workspace
				.getConfiguration(ConfigExtension.extensionName, resource)
				.get<string>("mcdevSource", "auto");
			return source === "bundled" || source === "custom" ? source : "auto";
		};
		// Scope identifiers stay internal; telemetry contains only normalized modes.
		const sourceModes = new Map(sourceScopes().map(resource => [resource?.toString(), readSource(resource)]));
		this.vscodeEditor.getContext().registerDisposable(
			VSCode.workspace.onDidChangeConfiguration(event => {
				for (const resource of sourceScopes()) {
					if (!event.affectsConfiguration(`${ConfigExtension.extensionName}.mcdevSource`, resource)) continue;
					const scope = resource?.toString();
					const next = readSource(resource);
					if (next === sourceModes.get(scope)) continue;
					sourceModes.set(scope, next);
					this.telemetryReporter?.track("mcdev.sourceChanged", { mcdevSource: next });
				}
			})
		);

		// Checks if is there any DevTools Project
		const isDevToolsProject = await this.isDevToolsProject();

		// Emit an activation event with project presence + ecosystem co-installation booleans
		for (const resource of sourceScopes()) {
			this.telemetryReporter.track("extension.activated", {
				isDevToolsProject,
				mcdevSource: readSource(resource),
				...detectEcosystem(this.extensionContext.extension.id)
			});
		}

		// Read the installed mcdev version off the activation critical path.
		this.mcdevVersionTelemetry = new McdevVersionTelemetry(this.telemetryReporter, this.lookupMcdevVersion);
		void this.mcdevVersionTelemetry.start();

		if (isDevToolsProject) await this.loadConfiguration();
	}

	/**
	 * Waits briefly for the version lookup, then drains telemetry with its own bounded timeout.
	 * @returns A promise settled when shutdown telemetry handling is complete.
	 */
	async disposeTelemetry(): Promise<void> {
		const reporter = this.telemetryReporter;
		if (!reporter) return;
		this.telemetryReporter = undefined;

		await this.mcdevVersionTelemetry?.waitForShutdown();
		await reporter.disposeAsync();
	}

	/**
	 * Checks if the current VSCode workspace has DevTools projects
	 *
	 * @async
	 * @returns {Promise<boolean>} true if there is a DevTools project else false
	 */
	async isDevToolsProject(): Promise<boolean> {
		const requiredProjectFiles = this.mcdev.getRequiredFiles() || [];
		// Checks if the required DevTools files exist in the folder/folders
		const filesInFolderResult = await Promise.all(
			requiredProjectFiles.map(
				async file => await this.vscodeEditor.getWorkspace().isFileInWorkspaceFolder(`**/${file}`)
			)
		);
		return filesInFolderResult.every(fileResult => fileResult);
	}

	/**
	 * Initiates the extension configuration methods
	 *
	 * @async
	 * @returns {Promise<void>}
	 */
	async loadConfiguration(): Promise<void> {
		try {
			// Register tree view unconditionally so VS Code can resolve the
			// declared viewsContainer; the provider returns empty data when
			// .mcdevrc.json is absent.
			this.treeDataProvider = registerTreeView(this.extensionContext);

			// Availability means the selected source resolves, not a mandatory global npm installation.
			const invocation = this.mcdev.getInvocation(this.vscodeEditor.getWorkspace().getWorkspaceFsPath());
			{
				// activate extension context variables
				this.activateContextVariables();
				// activate editor containers
				this.activateContainers();
				// activate menu commands
				this.activateMenuCommands();
				// activate document link providers
				this.activateLinkProviders();
				// logs initial extension information into output channel
				this.writeExtensionInformation();
				this.writeLog(
					this.mcdev.getPackageName(),
					`Selected mcdev source: ${invocation.source}`,
					EnumsExtension.LoggerLevel.INFO
				);
				void this.mcdev
					.lookupVersion(invocation.cwd)
					.then(result => {
						if (result.success)
							this.writeLog(
								this.mcdev.getPackageName(),
								`Selected mcdev version: ${result.stdStreams.output}`,
								EnumsExtension.LoggerLevel.INFO
							);
					})
					.catch(error =>
						this.writeLog(this.mcdev.getPackageName(), String(error), EnumsExtension.LoggerLevel.WARN)
					);
				// refresh metadata types in background from mcdev
				this.refreshMetadataTypesInBackground();
			}
		} catch (error) {
			this.writeLog(this.mcdev.getPackageName(), String(error), EnumsExtension.LoggerLevel.ERROR);
			await this.showInformationMessage("error", String(error), []);
		}
	}

	/**
	 * Installs DevTools package 'mcdev'
	 *
	 * @async
	 * @returns {Promise<void>}
	 */
	async mcdevInstall(): Promise<void> {
		const vscodeCommands = this.vscodeEditor.getCommands();

		// Asks user if he wishes to install mcdev
		const userAnswer = await this.showInformationMessage(
			"info",
			MessagesDevTools.noMcdevInstalled,
			Object.keys(EnumsExtension.Confirmation)
		);

		const handleInstallResult = async (success: boolean, error: string): Promise<void> => {
			// if mcdev was successfully installed -> reloads vscode editor window
			// else shows information error message
			if (success) {
				const reload = await this.showInformationMessage("info", MessagesDevTools.mcdevInstallSuccess, [
					"Reload Window"
				]);
				if (reload) vscodeCommands.reloadWorkspace();
			} else {
				this.showInformationMessage("error", MessagesDevTools.mcdevInstallError, []);
				if (error) this.writeLog(this.mcdev.getPackageName(), error, EnumsExtension.LoggerLevel.ERROR);
			}
		};

		if (userAnswer && userAnswer.toLowerCase() === EnumsExtension.Confirmation.Yes) {
			// Shows loading notification
			this.activateNotificationProgressBar(
				MessagesDevTools.mcdevInstallLoading,
				false,
				() =>
					new Promise(resolve => {
						// Installs DevTools package 'mcdev'
						const { success, error }: { success: boolean; error: string } = this.mcdev.install();
						handleInstallResult(success, error);
						resolve(success);
					})
			);
		}
	}

	/**
	 * Activates the extension context variables
	 *
	 * @returns {void}
	 */
	activateContextVariables(): void {
		const vscodeCommands = this.vscodeEditor.getCommands();
		const vscodeWorkspace = this.vscodeEditor.getWorkspace();
		// Sets vscode environment variable 'isproject' to true
		vscodeCommands.executeCommandContext(`${ConfigExtension.extensionName}.config.isproject`, [true]);
		// Mirrors the showTreeView setting into a context variable so the view when-clause can use it
		vscodeCommands.executeCommandContext(`${ConfigExtension.extensionName}.config.showTreeView`, [
			vscodeWorkspace.isConfigurationKeyEnabled(ConfigExtension.extensionName, "showTreeView")
		]);
	}

	/**
	 * Activates the extension containers
	 *
	 * @returns {void}
	 */
	activateContainers(): void {
		const vscodeWindow = this.vscodeEditor.getWindow();
		const vscodeCommands = this.vscodeEditor.getCommands();
		const vscodeContext = this.vscodeEditor.getContext();
		const vscodeWorkspace = this.vscodeEditor.getWorkspace();
		const packageName = this.mcdev.getPackageName();

		// Pre-creates the mcdev output channel bound to the mcdev-log language so
		// its content gets syntax highlighting from the bundled TextMate grammar
		vscodeWindow.createOutputChannel(packageName, "mcdev-log");

		// Sets the command when the status bar is clicked
		const statusBarCommand = `${ConfigExtension.extensionName}.openOutputChannel`;
		// Start with a loading spinner – caches are about to be populated
		const statusBarTitle = `$(loading~spin) ${this.mcdev.getPackageName()}`;

		// Registers the status bar command to display the Ouput Channel when clicked
		vscodeCommands.registerCommand({
			command: statusBarCommand,
			callbackAction: () => vscodeWindow.displayOutputChannel(packageName)
		});

		// Creates and displays the Status Bar Item
		vscodeWindow.createStatusBarItem(statusBarCommand, statusBarTitle, packageName);
		vscodeWindow.displayStatusBarItem(packageName);

		// Bind tooltip provider to the status bar item and render initial tooltip
		const statusBarItem = vscodeWindow.getStatusBarItem(packageName);
		this.tooltipProvider.setStatusBarItem(statusBarItem);
		this.tooltipProvider.update();

		// Toggle the status bar icon between a loading spinner and the idle icon
		// whenever the aggregate caching state changes.
		this.tooltipProvider.setLoadingStateCallback((isLoading: boolean) => {
			const icon = isLoading ? "loading~spin" : EnumsExtension.StatusBarIcon.success;
			this.updateStatusBar(packageName, this.getStatusBarTitle(icon, packageName), "");
		});

		// Register the command to toggle a user-level boolean setting
		vscodeContext.registerDisposable(
			VSCode.commands.registerCommand(`${ConfigExtension.extensionName}.toggleSetting`, (settingKey: string) => {
				const current = vscodeWorkspace.isConfigurationKeyEnabled(ConfigExtension.extensionName, settingKey);
				const nextValue = !current;
				const label = SETTING_LABELS[settingKey] ?? settingKey;
				VSCode.window.setStatusBarMessage(`${packageName}: Toggling ${label}...`, 1500);
				vscodeWorkspace.setConfigurationKey(ConfigExtension.extensionName, settingKey, nextValue);
				this.tooltipProvider.update();
			})
		);

		// Refresh the tooltip whenever settings change
		vscodeContext.registerDisposable(
			VSCode.workspace.onDidChangeConfiguration(e => {
				if (e.affectsConfiguration(ConfigExtension.extensionName)) {
					this.tooltipProvider.update();

					// Keep the showTreeView context variable in sync so the view when-clause updates live
					if (e.affectsConfiguration(`${ConfigExtension.extensionName}.showTreeView`)) {
						vscodeCommands.executeCommandContext(`${ConfigExtension.extensionName}.config.showTreeView`, [
							vscodeWorkspace.isConfigurationKeyEnabled(ConfigExtension.extensionName, "showTreeView")
						]);
					}

					for (const [settingKey, label] of Object.entries(SETTING_LABELS)) {
						if (!e.affectsConfiguration(`${ConfigExtension.extensionName}.${settingKey}`)) continue;
						const enabled = vscodeWorkspace.isConfigurationKeyEnabled(
							ConfigExtension.extensionName,
							settingKey
						);
						const state = enabled ? "enabled" : "disabled";
						VSCode.window.setStatusBarMessage(`${packageName}: ${label} ${state}.`, 2500);
						this.writeLog(
							packageName,
							`Setting '${label}' changed to ${state}.`,
							EnumsExtension.LoggerLevel.INFO
						);
					}
				}
			})
		);
	}

	/**
	 * Writes initial extension information to the output channel
	 *
	 * @async
	 * @returns {Promise<void>}
	 */
	async writeExtensionInformation(): Promise<void> {
		const context = this.vscodeEditor.getContext();
		const workspace = this.vscodeEditor.getWorkspace();
		const packageName = this.mcdev.getPackageName();

		// Gets the .mcdevrc file name from the required DevTools file list
		const configFileName = this.mcdev.getConfigFileName();
		// For every devtools project folder in the open workspace it retrieves the complete path of the .mcdevrc file
		const configFsPath = await workspace.findWorkspaceFiles(`**/${configFileName}`);
		// Builds the message to be displayed with the .mcdevrc file path
		const configFilePathMessage = configFsPath.map(path => `${MessagesDevTools.mcdevConfigFile} ${path}`);

		const messages = [
			`Extension name: ${context.getExtensionName()}`,
			`Extension version: ${context.getExtensionVersion()}`,
			...configFilePathMessage
		];
		// Prints the messages to the Output channel
		messages.forEach(message => this.writeLog(packageName, message, EnumsExtension.LoggerLevel.INFO));
	}

	/**
	 * Runs 'mcdev explainTypes --json' in the background after initial load and updates
	 * the metadata types list if any changes to types are detected. Failures are logged
	 * (and shown when `userInitiated`); the bundled list stays in use.
	 *
	 * @async
	 * @param {boolean} [userInitiated] - show messages to the user instead of only logging
	 * @returns {Promise<boolean>} true if the CLI list was loaded successfully
	 */
	async refreshMetadataTypesInBackground(userInitiated = false): Promise<boolean> {
		if (this.refreshingMetadataTypes) {
			if (userInitiated) await this.showInformationMessage("info", "Metadata type refresh already running.", []);
			return false;
		}
		this.refreshingMetadataTypes = true;
		const packageName = this.mcdev.getPackageName();
		this.tooltipProvider.addCacheEntry("metadataTypes", "Metadata Types");
		this.tooltipProvider.setCacheLoading("metadataTypes");
		this.tooltipProvider.update();
		this.writeLog(packageName, "Caching metadata types...", EnumsExtension.LoggerLevel.INFO);
		let failure: string | undefined;
		let updated = false;
		let count = 0;
		try {
			const workspacePath = this.vscodeEditor.getWorkspace().getWorkspaceFsPath();
			const types = await this.mcdev.runExplainTypes(workspacePath, reason => (failure = reason));
			if (types) {
				count = types.length;
				updated = this.mcdev.updateMetadataTypes(types);
			} else {
				failure ??= "no metadata types returned";
			}
		} catch (error) {
			failure = String(error);
		} finally {
			this.refreshingMetadataTypes = false;
			this.tooltipProvider.setCacheDone("metadataTypes");
		}
		if (failure) {
			this.writeLog(
				packageName,
				`Metadata types NOT refreshed (bundled list stays in use): ${failure}`,
				EnumsExtension.LoggerLevel.WARN
			);
			if (userInitiated)
				await this.showInformationMessage("error", `Metadata types not refreshed: ${failure}`, []);
			return false;
		}
		this.writeLog(
			packageName,
			updated
				? `Metadata types updated from '${packageName} explainTypes --json' (${count} types loaded)`
				: `Metadata types refreshed from '${packageName} explainTypes --json' (${count} types, no changes)`,
			EnumsExtension.LoggerLevel.INFO
		);
		this.tooltipProvider.update();
		this.treeDataProvider?.refresh();
		return true;
	}

	/**
	 * Refreshes the extension's internal caches: metadata types (from `mcdev et --json`),
	 * the per-project configured-types cache used by diagnostics, and the tree view.
	 * Backs the "mcdev: Refresh caches" palette command.
	 *
	 * @async
	 * @returns {Promise<void>}
	 */
	async refreshCaches(): Promise<void> {
		clearConfiguredTypesCache();
		this.treeDataProvider?.refresh();
		const ok = await this.refreshMetadataTypesInBackground(true);
		if (ok) {
			await this.showInformationMessage(
				"info",
				"Caches refreshed (metadata types, project config, tree view).",
				[]
			);
		}
	}

	/**
	 * Updates extension containers
	 *
	 * @param {string} containerName - name of the container
	 * @param {{ [key in TEditor.StatusBarFields]?: string }} fields - fields and values to update
	 * @returns {void}
	 */
	updateContainers(containerName: string, fields: { [key in TEditor.StatusBarFields]?: string }): void {
		const vscodeWindow = this.vscodeEditor.getWindow();
		// Updates the status bar container
		vscodeWindow.updateStatusBarItem(containerName, fields);
	}

	/**
	 * Shows a VScode Information message
	 *
	 * @async
	 * @param {("info" | "error")} type - modal message type
	 * @param {string} title - modal message
	 * @param {string[]} options - options in the modal
	 * @returns {Promise<string | undefined>} returs the option the user clicked or undefined if no option was selected
	 */
	async showInformationMessage(
		type: "info" | "error" | "warning",
		title: string,
		options: string[],
		isModal?: boolean
	): Promise<string | undefined> {
		const vscodeWindow = this.vscodeEditor.getWindow();
		let answer: string | undefined;
		if (type === "warning") {
			answer = await vscodeWindow.showWarningMessageWithOptions(title, options, isModal || false);
		} else if (type === "info") {
			answer = await vscodeWindow.showInformationMessageWithOptions(title, options, isModal || false);
		} else {
			answer = await vscodeWindow.showErrorMessageWithOptions(title, options);
		}
		return answer;
	}

	/**
	 * Writes logs to output channel according to Logger Level
	 *
	 * @param {string} ouputChannel - ouput channel name
	 * @param {string} message - message to be displayed
	 * @param {EnumsExtension.LoggerLevel} level - logger level
	 * @param {VsceLogger} [sessionLogger] - optional session-scoped logger for file output
	 * @returns {void}
	 */
	writeLog(
		ouputChannel: string,
		message: string,
		level: EnumsExtension.LoggerLevel,
		sessionLogger?: VsceLogger
	): void {
		const timestamp = Lib.getCurrentTime();
		const nonOutputLevel = [EnumsExtension.LoggerLevel.DEBUG, EnumsExtension.LoggerLevel.ERROR];
		// every logger level except output should be in format 'timestamp level: message'
		message = level !== EnumsExtension.LoggerLevel.OUTPUT ? `${timestamp} ${level}: ${message}` : message;

		if (!nonOutputLevel.includes(level)) this.logTextOutputChannel(ouputChannel, message);
		// write DEBUG/INFO/WARN/ERROR entries to the VSCE log file; skip OUTPUT (mcdev output)
		if (level !== EnumsExtension.LoggerLevel.OUTPUT && sessionLogger) {
			const isError = level === EnumsExtension.LoggerLevel.ERROR || level === EnumsExtension.LoggerLevel.WARN;
			sessionLogger.write(message, isError);
		}
		console.log(message);
	}

	/**
	 * Logs text to a specific Ouput Channel
	 *
	 * @param {string} name - name of the ouput channel
	 * @param {string} text - text to be displayed in the output channel
	 * @returns {void}
	 */
	logTextOutputChannel(name: string, text: string): void {
		try {
			const vscodeWindow = this.vscodeEditor.getWindow();
			vscodeWindow.appendTextToOutputChannel(name, text);
		} catch (error) {
			this.writeLog(this.mcdev.getPackageName(), error as string, EnumsExtension.LoggerLevel.ERROR);
		}
	}

	/**
	 * Shows a specific output channel by name
	 *
	 * @param {string} name - name of the channel
	 * @returns {void}
	 */
	showOuputChannel(name: string): void {
		try {
			const vscodeWindow = this.vscodeEditor.getWindow();
			vscodeWindow.displayOutputChannel(name);
		} catch (error) {
			this.writeLog(this.mcdev.getPackageName(), error as string, EnumsExtension.LoggerLevel.ERROR);
		}
	}

	/**
	 * Prompts the user with a selection of options and returns their choice.
	 *
	 * @param options - An array of strings representing the options to present to the user.
	 * @param title - The title of the prompt window.
	 * @param multipleOptions - A boolean indicating whether multiple options can be selected.
	 * @returns A promise that resolves to the user's selection. If `multipleOptions` is true,
	 *          it returns an array of selected options. If `multipleOptions` is false, it
	 *          returns a single selected option. If the user cancels the prompt, it returns `undefined`.
	 */
	async requestInputWithOptions(
		options: string[],
		title: string,
		multipleOptions: boolean
	): Promise<string | string[] | undefined> {
		const window = this.vscodeEditor.getWindow();
		const userAnswer = await window.showQuickPickOptions(options, title, multipleOptions);
		// Returns the user's selection or undefined if the user cancels the prompt
		if (!userAnswer) return;
		// Returns the selected options as an array if multiple options can be selected
		if (Array.isArray(userAnswer)) return userAnswer.map(answer => answer.label);
		// Returns the selected option as a string if only one option can be selected
		return userAnswer.label;
	}

	/**
	 * Prompts the user to enter free-form text and returns their input.
	 *
	 * @param {string} prompt - The message shown below the input field.
	 * @param {string} [placeHolder] - Optional placeholder text shown inside the input field.
	 * @returns {Promise<string | undefined>} The value entered by the user, or undefined if cancelled.
	 */
	async requestInputText(prompt: string, placeHolder?: string): Promise<string | undefined> {
		const window = this.vscodeEditor.getWindow();
		return window.showInputBox(prompt, placeHolder);
	}

	/**
	 * Opens a file in the editor given its path.
	 *
	 * @param path - The path of the file to open.
	 * @returns A promise that resolves when the file is opened in the editor.
	 *
	 * @throws Will log an error if the file cannot be opened.
	 */
	async openFileInEditor(path: string): Promise<void> {
		try {
			const workspace = this.vscodeEditor.getWorkspace();
			const window = this.vscodeEditor.getWindow();

			// Opens the file in the editor
			const document = await workspace.openDocument(path);
			window.showDocument(document);
		} catch (error) {
			this.writeLog(this.mcdev.getPackageName(), error as string, EnumsExtension.LoggerLevel.ERROR);
		}
	}

	/**
	 * Gets the current open tab file path
	 *
	 * @returns {(string | undefined)} - opened file path or undefined otherwise
	 */
	getActiveTabFilePath(): string | undefined {
		try {
			const vscodeWindow = this.vscodeEditor.getWindow();
			return vscodeWindow.getEditorOpenedFilePath();
		} catch (error) {
			this.writeLog(this.mcdev.getPackageName(), error as string, EnumsExtension.LoggerLevel.ERROR);
			return;
		}
	}

	/**
	 * Displays the Vscode In Progress modal
	 *
	 * @param {string} title - message to be displayed in the modal
	 * @param {boolean} cancellable - options to define if the modal is cancellable
	 * @param {TEditor.ProgressBarHandler} progressBarHandler - handler function when showing the in progress modal
	 * @returns {void}
	 */
	activateNotificationProgressBar(
		title: string,
		cancellable: boolean,
		progressBarHandler: TEditor.ProgressBarHandler
	): void {
		const vscodeWindow = this.vscodeEditor.getWindow();
		vscodeWindow.showProgressBar(title, "Notification", cancellable, progressBarHandler);
	}

	/**
	 * Filters the given files to only those whose metadata type supports the specified action.
	 * For files where the type is not known (no metadataType field), the file is kept (permissive).
	 * When unsupported types are found, an error notification is shown and the error is logged.
	 *
	 * @param {TDevTools.IExecuteFileDetails[]} files - selected files to validate
	 * @param {string} action - action to validate (e.g. "delete", "deploy", "retrieve")
	 * @returns {TDevTools.IExecuteFileDetails[]} subset of files whose type supports the action
	 */
	filterSupportedFiles(files: TDevTools.IExecuteFileDetails[], action: string): TDevTools.IExecuteFileDetails[] {
		const unsupportedTypes: string[] = [];
		const supportedFiles = files.filter(file => {
			if (!file.metadataType) return true; // no type info at this path depth → pass through (permissive)
			const supported = this.mcdev.isActionSupportedForType(action, file.metadataType);
			if (!supported && !unsupportedTypes.includes(file.metadataType)) unsupportedTypes.push(file.metadataType);
			return supported;
		});
		if (unsupportedTypes.length) this.showActionNotSupportedError(action, unsupportedTypes);
		return supportedFiles;
	}

	/**
	 * Shows an error notification (without a loading bar) when a command is invoked for a
	 * metadata type that does not support the requested action.
	 * The error is logged to the extension's output channel and written to the VSCE log file.
	 * When ALL selected items are unsupported the error replaces the "running command" overlay
	 * (handlers return early before calling executeCommand). When only SOME items are unsupported
	 * the error notification appears alongside the running-command progress bar.
	 *
	 * @param {string} action - the action that is not supported
	 * @param {string[]} metadataTypes - list of metadata type api names that do not support the action
	 * @returns {void}
	 */
	showActionNotSupportedError(action: string, metadataTypes: string[]): void {
		const packageName = this.mcdev.getPackageName();
		const message = MessagesEditor.unsupportedAction(action, metadataTypes);

		// Create a dedicated log session so the error is persisted to the VSCE log file
		const sessionLogger = new VsceLogger();
		try {
			const workspacePath = this.vscodeEditor.getWorkspace().getWorkspaceFsPath();
			sessionLogger.startSession(workspacePath);
		} catch {
			// If workspace path is unavailable, skip file logging
		}
		// Logs to output channel (WARN appears there) and to the vsce-log file
		this.writeLog(packageName, message, EnumsExtension.LoggerLevel.WARN, sessionLogger);
		// Keep the log file since an error was logged
		sessionLogger.endSession(false);

		// Show error popup without a loading bar (fire-and-forget, same appearance as mcdev failure)
		this.showInformationMessage("error", message, []);
	}

	/**
	 * Registers the extension menu commands
	 *
	 * @returns {void}
	 */
	activateMenuCommands(): void {
		const vscodeCommands = this.vscodeEditor.getCommands();

		ConfigExtension.menuCommands.forEach(command =>
			// For all the menu commands configured it will register the command and execution action
			vscodeCommands.registerCommand({
				command: `${ConfigExtension.extensionName}.${command}`,
				callbackAction: (files: string[]) => {
					const activeTabFilePath = this.getActiveTabFilePath();
					// When the menu command is done from the file tab it requires the active open file path
					if (!files.length && activeTabFilePath) files = [activeTabFilePath];
					if (files.length) this.executeMenuCommand(command, files);
				}
			})
		);

		// Register the palette-only "Refresh caches" command (id kept as restartExtension) that reloads metadata types and caches
		vscodeCommands.registerCommand({
			command: `${ConfigExtension.extensionName}.restartExtension`,
			callbackAction: () => this.refreshCaches()
		});

		// Register project setup commands (palette-only, no file context)
		vscodeCommands.registerCommand({
			command: `${ConfigExtension.extensionName}.init`,
			callbackAction: () => this.handleInteractiveCommand("init")
		});
		vscodeCommands.registerCommand({
			command: `${ConfigExtension.extensionName}.join`,
			callbackAction: () => this.handleInteractiveCommand("join")
		});
		vscodeCommands.registerCommand({
			command: `${ConfigExtension.extensionName}.reloadBUs`,
			callbackAction: () => {
				const workspacePath = this.vscodeEditor.getWorkspace().getWorkspaceFsPath();
				this.executeCommand("reloadBUs", { projectPath: workspacePath });
			}
		});
		vscodeCommands.registerCommand({
			command: `${ConfigExtension.extensionName}.upgrade`,
			callbackAction: () => {
				const workspacePath = this.vscodeEditor.getWorkspace().getWorkspaceFsPath();
				this.executeCommand("upgrade", { projectPath: workspacePath });
			}
		});
	}

	/**
	 * Registers document link, diagnostic, hover and code-action providers.
	 * Delegates to the extracted {@link activateLinkProviders} module.
	 *
	 * @returns {void}
	 */
	activateLinkProviders(): void {
		activateLinkProviders({
			vscodeContext: this.vscodeEditor.getContext(),
			vscodeWorkspace: this.vscodeEditor.getWorkspace(),
			mcdev: this.mcdev,
			tooltipProvider: this.tooltipProvider,
			writeLog: (channel, message, level) => this.writeLog(channel, message, level),
			executeCommand: (command, params) => this.executeCommand(command, params)
		});
	}

	/**
	 * Executes the Menu Command by command name
	 *
	 * @param {string} command - command name
	 * @param {string[]} files - selected files paths
	 * @returns {void}
	 */
	executeMenuCommand(command: string, files: string[]): void {
		// Convert paths to file structure defined for DevTools Commands
		const selectedFiles = this.mcdev.convertPathsToFiles(files);

		// menu commands handlers
		const menuCommandsHandlers: { [key: string]: () => void } = {
			changekey: () => this.handleChangeKeyCommand(selectedFiles),
			copytobu: () => this.handleCopyToBUCommand(selectedFiles),
			delete: () => this.handleDeleteCommand(selectedFiles),
			deploy: () => this.handleDeployCommand(selectedFiles),
			retrieve: () => this.handleRetrieveCommand(selectedFiles),
			execute: () => this.handleLifecycleCommand("execute", selectedFiles),
			schedule: () => this.handleLifecycleCommand("schedule", selectedFiles),
			pause: () => this.handleLifecycleCommand("pause", selectedFiles),
			stop: () => this.handleLifecycleCommand("stop", selectedFiles),
			publish: () => this.handleLifecycleCommand("publish", selectedFiles),
			validate: () => this.handleLifecycleCommand("validate", selectedFiles),
			refresh: () => this.handleLifecycleCommand("refresh", selectedFiles),
			build: () => this.handleBuildCommand(selectedFiles),
			createDeltaPkg: () => this.handleCreateDeltaPkgCommand(),
			fixKeys: () => this.handleFixKeysCommand(selectedFiles)
		};

		const menuCommandHandler = menuCommandsHandlers[command];
		// Executes the menu command handler
		if (menuCommandHandler) menuCommandHandler();
		else
			this.writeLog(
				this.mcdev.getPackageName(),
				`[index_executeMenuCommand]: Invalid Menu Command: ${command}`,
				EnumsExtension.LoggerLevel.ERROR
			);
	}

	/**
	 * Handles the "Copy to BU" command by requesting user input for the action to perform,
	 * selecting the target business units, and executing the appropriate commands.
	 *
	 * @param files - An array of file details to be processed.
	 * @returns A promise that resolves when the command execution is complete.
	 * @throws Will log and handle any errors that occur during the execution.
	 */
	async handleCopyToBUCommand(files: TDevTools.IExecuteFileDetails[]): Promise<void> {
		try {
			// Filter out metadata types that do not support deploy (clone requires deployability)
			const supportedFiles = this.filterSupportedFiles(files, "deploy");
			if (!supportedFiles.length) return;
			files = supportedFiles;

			// Request user to select the action to perform
			const userCopyToBUAnswer = (await this.requestInputWithOptions(
				Object.keys(EnumsDevTools.CopyToBUOptions),
				MessagesEditor.copyToBuPrompt,
				false
			)) as string | undefined;

			// If no action is selected, return
			if (!userCopyToBUAnswer) return;
			// Get the selected project paths without deplicates
			const selectedProjectPaths = Lib.removeDuplicates(files.map(file => file.projectPath)) as string[];

			// For each selected project path
			selectedProjectPaths.forEach(async selectedProjectPath => {
				// Filter the files by the selected project path
				const filesByProject = files.filter(file => file.projectPath === selectedProjectPath);

				// Select the business units for the selected project path
				const selectedBUs = (await this.selectBusinessUnits(selectedProjectPath, {
					multiBUs: false
				})) as string[];

				if (!selectedBUs.length) return;

				// Execute the 'clone' command with the selected files and business units
				await this.executeCommand("clone", {
					filesDetails: filesByProject,
					targetBusinessUnit: selectedBUs
				});

				// If the user selected the 'Copy And Deploy' option, deploy the copied files to the selected business units
				if (userCopyToBUAnswer.toLowerCase() === EnumsDevTools.CopyToBUOptions["Copy And Deploy"]) {
					const targetBUsFiles = selectedBUs.flatMap(selectedBU =>
						filesByProject.map(file =>
							file.path.replace(
								`/retrieve/${file.credentialsName}/${file.businessUnit}`,
								`/deploy/${selectedBU}`
							)
						)
					);
					// Execute the 'deploy' command with the selected files and target business units
					this.executeMenuCommand("deploy", targetBUsFiles);
				}
			});
		} catch (error) {
			// Show error message if no credentials are found in the mcdevrc file
			this.writeLog(this.mcdev.getPackageName(), error as string, EnumsExtension.LoggerLevel.ERROR);
			// Update the status bar with the error message
			this.updateStatusBar(
				this.mcdev.getPackageName(),
				this.getStatusBarTitle("error", this.mcdev.getPackageName()),
				"error"
			);
		}
	}

	/**
	 * Handles the Menu Command 'delete'
	 *
	 * @async
	 * @param {string[]} files - selected files paths
	 * @returns {Promise<void>}
	 */
	async handleDeleteCommand(files: TDevTools.IExecuteFileDetails[]): Promise<void> {
		// Filter out metadata types that do not support delete
		const supportedFiles = this.filterSupportedFiles(files, "delete");
		if (!supportedFiles.length) return;
		// Get the file names and metadata types to display in the confirmation message
		const fileNamesList = supportedFiles.map(file => `${file.filename} (${file.metadataType})`);
		// Request user confirmation to delete the selected files
		const confirmationAnswer = await this.showInformationMessage(
			"warning",
			MessagesEditor.deleteConfirmation(fileNamesList),
			Object.keys(EnumsExtension.Confirmation),
			true
		);
		// If the user cancels the confirmation, return
		if (!confirmationAnswer || confirmationAnswer.toLowerCase() !== EnumsExtension.Confirmation.Yes) return;
		// Execute the 'delete' command
		this.executeCommand("delete", { filesDetails: supportedFiles });
	}

	/**
	 * Handles the Menu Command 'deploy'
	 *
	 * @param {string[]} files - selected files paths
	 * @returns {void}
	 */
	handleDeployCommand(files: TDevTools.IExecuteFileDetails[]): void {
		// Filter out metadata types that do not support deploy
		const supportedFiles = this.filterSupportedFiles(files, "deploy");
		if (!supportedFiles.length) return;
		this.executeCommand("deploy", { filesDetails: supportedFiles });
	}

	/**
	 * Reads a JSON file and returns its top-level attribute names.
	 * When the given path is not a .json file, the method looks for a sibling .json file
	 * with the same base name (e.g. myEmail.amp → myEmail.json) so that clicking on a
	 * related file still surfaces the correct field list.
	 * Returns an empty array when no readable JSON object can be found.
	 *
	 * @private
	 * @param {string} filePath - absolute path to the file
	 * @returns {string[]} sorted top-level keys, or [] on error
	 */
	private readJsonTopLevelKeys(filePath: string): string[] {
		try {
			let jsonPath = filePath;
			if (!filePath.endsWith(".json")) {
				// Derive the related .json path by replacing the last extension
				const lastDotIndex = filePath.lastIndexOf(".");
				const basePathWithoutExt = lastDotIndex > -1 ? filePath.substring(0, lastDotIndex) : filePath;
				const candidatePath = `${basePathWithoutExt}.json`;
				if (File.fileExists(candidatePath).length > 0) {
					jsonPath = candidatePath;
				} else if (filePath.endsWith("-doc.md")) {
					const candidatePath = `${filePath.split("-doc.md")[0]}-meta.json`;
					if (File.fileExists(candidatePath).length > 0) {
						jsonPath = candidatePath;
					}
				}
			}
			const content = File.readFileSync(Lib.removeLeadingRootDrivePath(jsonPath));
			const parsed = JSON.parse(content);
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				return Object.keys(parsed).sort();
			}
		} catch {
			// File is not JSON or cannot be read; caller will fall back to free-text input
		}
		return [];
	}

	/**
	 * Handles the Menu Command 'changekey'.
	 * Prompts the user for the key-change method (field name or custom value) and
	 * runs `mcdev deploy ... --changeKeyField` or `--changeKeyValue` accordingly.
	 * Only works with files from the retrieve folder.
	 *
	 * @async
	 * @param {TDevTools.IExecuteFileDetails[]} files - selected files
	 * @returns {Promise<void>}
	 */
	async handleChangeKeyCommand(files: TDevTools.IExecuteFileDetails[]): Promise<void> {
		// Filter out metadata types that do not support changeKey
		const supportedFiles = this.filterSupportedFiles(files, "changekey");
		if (!supportedFiles.length) return;

		let changeKeyField: string | undefined;
		let changeKeyValue: string | undefined;

		if (supportedFiles.length > 1) {
			// Multiple files selected: all must share the same metadata type for "change key by field".
			const distinctTypes = [...new Set(supportedFiles.map(f => f.metadataType).filter(Boolean))] as string[];
			if (distinctTypes.length > 1) {
				this.showInformationMessage("error", MessagesEditor.changeKeyMixedTypesError(distinctTypes), []);
				return;
			}
			// All files share the same type: scan the first file and show the same
			// type-to-filter QuickPick as in single-file "Field" mode.
			const jsonKeys = this.readJsonTopLevelKeys(supportedFiles[0].path);
			if (jsonKeys.length) {
				changeKeyField = (await this.requestInputWithOptions(
					jsonKeys,
					MessagesEditor.changeKeyFieldListPrompt,
					false
				)) as string | undefined;
			} else {
				changeKeyField = await this.requestInputText(MessagesEditor.changeKeyFieldPrompt);
			}
			if (!changeKeyField) return;
		} else {
			// Single file selected: ask the user to choose between field or custom value
			const method = (await this.requestInputWithOptions(
				Object.keys(EnumsDevTools.ChangeKeyOptions),
				MessagesEditor.changeKeyMethodPrompt,
				false
			)) as string | undefined;
			if (!method) return;

			// QuickPick returns the option key as a label (e.g. "Field"); lowercasing it
			// matches the enum value (e.g. ChangeKeyOptions.Field = "field") – same pattern
			// as CopyToBUOptions comparisons in this file.
			if (method.toLowerCase() === EnumsDevTools.ChangeKeyOptions.Field) {
				// Try to populate the QuickPick from the file's JSON top-level keys so the
				// user can start typing to filter; fall back to free-text when unavailable.
				const jsonKeys = this.readJsonTopLevelKeys(supportedFiles[0].path);
				if (jsonKeys.length) {
					changeKeyField = (await this.requestInputWithOptions(
						jsonKeys,
						MessagesEditor.changeKeyFieldListPrompt,
						false
					)) as string | undefined;
				} else {
					changeKeyField = await this.requestInputText(MessagesEditor.changeKeyFieldPrompt);
				}
				if (!changeKeyField) return;
			} else {
				changeKeyValue = await this.requestInputText(MessagesEditor.changeKeyValuePrompt);
				if (!changeKeyValue) return;
			}
		}

		const executeParams: TDevTools.IExecuteParameters = { filesDetails: supportedFiles };
		if (changeKeyField) executeParams.changeKeyField = changeKeyField;
		else if (changeKeyValue) executeParams.changeKeyValue = changeKeyValue;

		this.executeCommand("changekey", executeParams);
	}

	/**
	 * Handles the Menu Command 'retrieve'
	 *
	 * @param {string[]} files - selected files paths
	 * @returns {void}
	 */
	handleRetrieveCommand(files: TDevTools.IExecuteFileDetails[]): void {
		// Get the selected project paths without deplicates
		const selectedProjectPaths = Lib.removeDuplicates(files.map(file => file.projectPath)) as string[];
		selectedProjectPaths.forEach(async selectedProjectPath => {
			// Filter the files by the selected project path and if exists any credential folder
			const filesByProject = files.filter(file => file.projectPath === selectedProjectPath);
			// Filter the files by the selected project path and if exists any credential folder
			const credentialFolders = filesByProject.filter(file => file.level === "cred_folder");
			// Filter the files by the selected project path and if exists any business unit folder
			const buFolders = filesByProject.filter(file => file.level === "bu_folder");

			if (credentialFolders.length) {
				const newFiles: TDevTools.IExecuteFileDetails[] = [];
				for (const credential of credentialFolders) {
					// Requests user to select a business unit to retrieve
					const selectedBU = (await this.selectBusinessUnits(selectedProjectPath, {
						multiBUs: false,
						credential: credential.credentialsName
					})) as string[];

					if (!selectedBU.length) continue;

					const businessUnitsPaths = selectedBU.map(
						businessUnit => `${credential.path}/${businessUnit.split("/")[1]}`
					);
					newFiles.push(...this.mcdev.convertPathsToFiles(businessUnitsPaths));
				}
				files = newFiles;
			} else if (buFolders.length) {
				// Requests yser to select the metadata types to retrieve
				const selectedMDTypes = (await this.selectMetaDataTypes("retrieve")) as string[];
				if (!selectedMDTypes.length) return;

				// creates an array of paths for each business unit folder and metadata types selected
				const mdTypesPaths = selectedMDTypes.flatMap(mdType =>
					buFolders.map(buFolder => `${buFolder.path}/${mdType}`)
				);
				files = this.mcdev.convertPathsToFiles(mdTypesPaths);
			}
			// Filter out metadata types that do not support retrieve (catches custom/demo folder names)
			const retrieveFiles = this.filterSupportedFiles(files, "retrieve");
			if (!retrieveFiles.length) return;
			this.executeCommand("retrieve", { filesDetails: retrieveFiles });
		});
	}

	/**
	 * Handles interactive commands (init, join) by opening a VS Code Terminal panel.
	 * These commands use inquirer for complex interactive flows and need direct user input.
	 */
	async handleInteractiveCommand(command: string): Promise<void> {
		try {
			const packageName = this.mcdev.getPackageName();
			const invocation = this.mcdev.getInvocation(this.vscodeEditor.getWorkspace().getWorkspaceFsPath());
			// Choose an explicit shell so quoting matches the terminal, retaining direct TTY input.
			const shellPath = VSCode.env.shell;
			const shell = /(?:powershell|pwsh)(?:\.exe)?$/i.test(shellPath)
				? "powershell"
				: /cmd(?:\.exe)?$/i.test(shellPath)
					? "cmd"
					: "posix";
			const commandText = mcdevShellCommand(invocation, [command], shell);
			const terminal = VSCode.window.createTerminal({
				name: `${packageName} ${command}`,
				cwd: invocation.cwd,
				shellPath,
				env: { MCDEV_RUNTIME_SOURCE: invocation.source === "bundled" ? "bundled" : null }
			});
			terminal.show();
			terminal.sendText(commandText);
		} catch (error) {
			this.writeLog(this.mcdev.getPackageName(), String(error), EnumsExtension.LoggerLevel.ERROR);
			await this.showInformationMessage("error", String(error), []);
		}
	}

	/**
	 * Handles lifecycle commands (execute, schedule, pause, stop, publish, validate, refresh).
	 * These commands operate on selected files from the retrieve folder.
	 */
	handleLifecycleCommand(command: string, files: TDevTools.IExecuteFileDetails[]): void {
		const supportedFiles = this.filterSupportedFiles(files, command);
		if (!supportedFiles.length) return;
		this.executeCommand(command, { filesDetails: supportedFiles });
	}

	/**
	 * Handles the build command by prompting the user for source/target BU, markets, and whether
	 * to clear the deploy folder (maps to mcdev `--purge` / `--no-purge`).
	 */
	async handleBuildCommand(files: TDevTools.IExecuteFileDetails[]): Promise<void> {
		try {
			if (!files.length) return;
			const supportedFiles = this.filterSupportedFiles(files, "build");
			if (!supportedFiles.length) return;
			const projectPath = supportedFiles[0].projectPath;
			const projectConfig = this.mcdev.retrieveProjectCredentialsConfig(projectPath);

			const buFrom = (await this.selectBusinessUnits(projectPath, {
				multiBUs: false,
				businessUnitsPrompt: MessagesEditor.businessUnitsFromPrompt
			})) as string[];
			if (!buFrom?.length) return;

			const markets = projectConfig.getMarkets();
			if (!markets.length) {
				this.showInformationMessage(
					"error",
					"No markets defined in .mcdevrc.json. Please configure markets first.",
					[]
				);
				return;
			}

			const marketFrom = (await this.requestInputWithOptions(markets, "Select source market:", false)) as
				string | undefined;
			if (!marketFrom) return;

			const buTo = (await this.selectBusinessUnits(projectPath, {
				multiBUs: false,
				businessUnitsPrompt: MessagesEditor.businessUnitsToPrompt
			})) as string[];
			if (!buTo?.length) return;

			const marketTo = (await this.requestInputWithOptions(markets, "Select target market:", false)) as
				string | undefined;
			if (!marketTo) return;

			const purgeChoice = (await this.requestInputWithOptions(
				[MessagesEditor.buildPurgeOptionYes, MessagesEditor.buildPurgeOptionNo],
				MessagesEditor.buildPurgePrompt,
				false
			)) as string | undefined;
			if (!purgeChoice) return;

			this.executeCommand("build", {
				filesDetails: supportedFiles,
				buFrom: buFrom[0],
				buTo: buTo[0],
				marketFrom,
				marketTo,
				purge: purgeChoice === MessagesEditor.buildPurgeOptionYes
			});
		} catch (error) {
			this.writeLog(this.mcdev.getPackageName(), error as string, EnumsExtension.LoggerLevel.ERROR);
		}
	}

	/**
	 * Handles the createDeltaPkg command by prompting for a git range and whether to clear the
	 * deploy folder (maps to mcdev `--purge` / `--no-purge`).
	 */
	async handleCreateDeltaPkgCommand(): Promise<void> {
		try {
			const range = (
				await this.requestInputText("Enter git range (branch name, commit hash, or range like a..b):", "main")
			)?.trim();
			if (!range) return;

			const purgeChoice = (await this.requestInputWithOptions(
				[MessagesEditor.buildPurgeOptionYes, MessagesEditor.buildPurgeOptionNo],
				MessagesEditor.buildPurgePrompt,
				false
			)) as string | undefined;
			if (!purgeChoice) return;

			const workspacePath = this.vscodeEditor.getWorkspace().getWorkspaceFsPath();
			this.executeCommand("createDeltaPkg", {
				range,
				projectPath: workspacePath,
				purge: purgeChoice === MessagesEditor.buildPurgeOptionYes
			});
		} catch (error) {
			this.writeLog(this.mcdev.getPackageName(), error as string, EnumsExtension.LoggerLevel.ERROR);
		}
	}

	/**
	 * Handles the fixKeys command with a destructive-action warning dialog.
	 */
	async handleFixKeysCommand(files: TDevTools.IExecuteFileDetails[]): Promise<void> {
		const supportedFiles = this.filterSupportedFiles(files, "fixkeys");
		if (!supportedFiles.length) return;
		const confirmationAnswer = await this.showInformationMessage(
			"warning",
			"Fix Keys is a destructive operation that renames keys across your Business Unit. " +
				"You should carefully review the output and may need to rerun the command. Continue?",
			Object.keys(EnumsExtension.Confirmation),
			true
		);
		if (!confirmationAnswer || confirmationAnswer.toLowerCase() !== EnumsExtension.Confirmation.Yes) return;
		this.executeCommand("fixKeys", { filesDetails: supportedFiles });
	}

	/**
	 * Selects business units based on the provided project path and options.
	 *
	 * @param {string} projectPath - The path to the project.
	 * @param {Object} options - The options for selecting business units.
	 * @param {boolean} options.multiBUs - Indicates if multiple business units can be selected.
	 * @param {string} [options.businessUnitsPrompt] - Quick-pick title for BU selection (defaults to generic prompt).
	 * @returns {Promise<string[] | undefined>} A promise that resolves to an array of selected business units or undefined.
	 * @throws {Error} If no credentials or business units are found.
	 */
	async selectBusinessUnits(
		projectPath: string,
		{
			multiBUs,
			credential,
			businessUnitsPrompt: buPrompt
		}: { multiBUs: boolean; credential?: string; businessUnitsPrompt?: string }
	): Promise<string[] | undefined> {
		// Get the credentials and business units from the mcdevrc file
		const projectCredsConfig = this.mcdev.retrieveProjectCredentialsConfig(projectPath);
		// Get the credentials from the mcdevrc file
		const credentials = projectCredsConfig.getAllCredentials();
		let selectedCred: string | undefined;
		let selectedBUs: string[] | undefined;
		let errorMessage = "";

		// Skip credential selection if a credential is provided
		if (credential && credentials.includes(credential)) selectedCred = credential;
		// Skip user selection if only one credential is found
		else if (credentials.length === 1) selectedCred = credentials[0];
		// Request user to select a credential if multiple credentials are found
		else if (credentials.length > 1)
			// Request user to select a credential
			selectedCred = (await this.requestInputWithOptions(credentials, MessagesEditor.credentialPrompt, false)) as
				string | undefined;
		else {
			// Show error message if no credentials are found in the mcdevrc file
			errorMessage = MessagesEditor.noCredentialFound;
		}

		// If a credential is selected, request user to select a business unit
		if (selectedCred) {
			// Get the business units associated with the selected credential
			const businessUnits = projectCredsConfig.getBusinessUnitsByCredential(selectedCred);
			// Skip user selection if only one business unit is found
			if (businessUnits.length === 1) selectedBUs = [businessUnits[0]];
			else if (businessUnits.length > 1) {
				// Request user to select a business unit
				selectedBUs = (await this.requestInputWithOptions(
					businessUnits,
					buPrompt ?? MessagesEditor.businessUnitsPrompt,
					multiBUs
				)) as string[] | undefined;
			} else {
				// Show error message if no business units are found for the selected credential
				errorMessage = MessagesEditor.noBusinessUnitsFound(selectedCred);
			}
		}

		// Return the selected business units
		if (selectedCred && selectedBUs) return [selectedBUs].flat().map(bu => `${selectedCred}/${bu}`);
		// Show error message if no credential or business units are found
		if (errorMessage) {
			this.writeLog(this.mcdev.getPackageName(), errorMessage, EnumsExtension.LoggerLevel.WARN);
			const openConfigFile = await this.showInformationMessage("error", errorMessage, ["Open config file"]);
			// Open the mcdevrc file in the editor
			if (openConfigFile) this.openFileInEditor(`${this.mcdev.getConfigFilePath(projectPath)}`);
			throw new Error(errorMessage);
		}
		return [];
	}

	async selectMetaDataTypes(action: string) {
		try {
			const metadataTypes = this.mcdev.retrieveSupportedMetadataDataTypes(action);
			const metadataTypesNames = metadataTypes.map(mdTypes => mdTypes.name).sort();
			const selectedMDTypes = (await this.requestInputWithOptions(
				metadataTypesNames,
				MessagesEditor.metaDataTypePrompt,
				true
			)) as string | undefined;
			if (selectedMDTypes)
				return metadataTypes
					.filter(mdType => selectedMDTypes.includes(mdType.name))
					.map(mdType => mdType.apiName);
			return [];
		} catch (error) {
			this.writeLog(this.mcdev.getPackageName(), error as string, EnumsExtension.LoggerLevel.WARN);
			return;
		}
	}

	/**
	 * Generates a status bar title string with an icon and name.
	 *
	 * @param iconName - The name of the icon to be displayed in the status bar.
	 * @param name - The name to be displayed next to the icon in the status bar.
	 * @returns The formatted status bar title string.
	 */
	getStatusBarTitle(iconName: string, name: string): string {
		// Get the status bar icon based on the icon name (fall back to the raw name for ad-hoc codicons)
		const statusBarIcon =
			EnumsExtension.StatusBarIcon[iconName as keyof typeof EnumsExtension.StatusBarIcon] || iconName;
		// Codicon names consist only of letters, digits, hyphens, and tildes; emoji/unicode chars are used directly
		const iconText = /^[a-zA-Z0-9~-]+$/.test(statusBarIcon) ? `$(${statusBarIcon})` : statusBarIcon;
		return `${iconText} ${name}`;
	}

	/**
	 * Updates the status bar with the specified name, title, and color.
	 *
	 * @param name - The name of the status bar item to update.
	 * @param title - The text to display in the status bar.
	 * @param color - The background color of the status bar item.
	 * @returns void
	 */
	updateStatusBar(name: string, title: string, color: string): void {
		this.updateContainers(name, { text: title, backgroundColor: color });
	}

	/**
	 * Executes a given command with specified parameters and updates the status bar and logs accordingly.
	 *
	 * @param {string} command - The command to be executed.
	 * @param {TDevTools.IExecuteParameters} executeParameters - The parameters required for command execution.
	 * @returns {Promise<boolean>} - A promise that resolves to a boolean indicating the success of the command execution.
	 *
	 */
	executeCommand(command: string, executeParameters: TDevTools.IExecuteParameters): Promise<boolean> {
		return this.runCommand(command, executeParameters);
	}

	/** Offer a separate, explicitly coordinated repair for each affected project. */
	private async offerProjectUpgrade(context: McdevUpgradeContext): Promise<void> {
		let configVersion = "unknown";
		let cliVersion = "unknown";
		try {
			const config = JSON.parse(readFileSync(this.mcdev.getConfigFilePath(context.projectPath), "utf8"));
			if (config && typeof config === "object" && !Array.isArray(config)) {
				configVersion =
					config.version === undefined
						? "not specified"
						: typeof config.version === "string" && config.version.trim()
							? config.version.trim()
							: "unknown";
			}
		} catch {
			// An unreadable config must not hide the explicit CLI repair guidance.
		}
		try {
			const version = await this.mcdev.lookupInvocationVersion(context.invocation);
			if (version.success && version.stdStreams.output.trim()) cliVersion = version.stdStreams.output.trim();
		} catch {
			// Version discovery is informational; keep the repair offer available.
		}
		const answer = await this.showInformationMessage(
			"warning",
			MessagesEditor.projectUpgradeRequired(context.projectPath, configVersion, cliVersion),
			[MessagesEditor.projectUpgradeAction, "More Details"]
		);
		if (answer === "More Details") this.showOuputChannel(this.mcdev.getPackageName());
		if (answer !== MessagesEditor.projectUpgradeAction) return;
		const confirmation = await this.showInformationMessage(
			"warning",
			MessagesEditor.projectUpgradeConfirmation(context.projectPath),
			[MessagesEditor.projectUpgradeConfirmAction],
			true
		);
		if (confirmation !== MessagesEditor.projectUpgradeConfirmAction) return;
		await this.runCommand("upgrade", { projectPath: context.projectPath }, context);
	}

	/** Share progress, logging, telemetry and cancellation with confirmed repairs. */
	private runCommand(
		command: string,
		executeParameters: TDevTools.IExecuteParameters,
		upgradeContext?: McdevUpgradeContext
	): Promise<boolean> {
		// Gets the package name from the mcdev instance
		const packageName = this.mcdev.getPackageName();
		// Sets the status bar title and icon based on the command execution
		const initialStatusBarTitle = this.getStatusBarTitle(command, packageName);

		// Create a new session-scoped VSCE logger for this command execution to avoid
		// shared mutable state when multiple commands run concurrently
		const sessionLogger = new VsceLogger();
		try {
			const workspacePath =
				typeof executeParameters.projectPath === "string"
					? executeParameters.projectPath
					: this.vscodeEditor.getWorkspace().getWorkspaceFsPath();
			sessionLogger.startSession(workspacePath);
		} catch {
			// If the workspace path is unavailable, file logging is skipped for this session
		}

		// Tracks the progress-bar reporter so executeOnOutput can update the popup message
		let progressReporter: TEditor.ProgressBar | null = null;
		// Tracks the last full mcdev command string (used in the cancellation log message)
		let lastRunCommand = "";
		// Wall-clock start used to measure command duration for telemetry
		const commandStartMs = Date.now();

		/**
		 * Executes logging based on the provided output information.
		 * When an info line begins with the "Running DevTools Command:" prefix it also
		 * updates the progress-bar popup to show the actual mcdev command (without
		 * --noLogColors which adds no value in the UI) and records it for the cancel log.
		 *
		 * @param {Object} param - The output logger object.
		 * @param {string} [param.info=""] - Informational message to log.
		 * @param {string} [param.output=""] - Output message to log.
		 * @param {string} [param.error=""] - Error message to log.
		 */
		const executeOnOutput = ({ info = "", output = "", error = "" }: TUtils.IOutputLogger) => {
			const message = info || output || error;
			// Sets the logger level according to the output received
			let loggerLevel = EnumsExtension.LoggerLevel.DEBUG;
			if (info) loggerLevel = EnumsExtension.LoggerLevel.INFO;
			if (output) loggerLevel = EnumsExtension.LoggerLevel.OUTPUT;
			if (error) loggerLevel = EnumsExtension.LoggerLevel.WARN;

			// When a "Running DevTools Command: ..." info line arrives, extract the mcdev
			// command and update the progress-bar notification to show it (minus --noLogColors).
			const runningPrefix = `${MessagesDevTools.mcdevRunningCommand} `;
			const trimmedInfo = info.trimStart();
			if (info && trimmedInfo.startsWith(runningPrefix)) {
				lastRunCommand = trimmedInfo.slice(runningPrefix.length).trimEnd();
				if (progressReporter) {
					const displayCommand = lastRunCommand
						.replace(/ --noLogColors/g, "")
						.replace(/ --y/g, "")
						.trimEnd();
					progressReporter.report({ message: `Running ${displayCommand}` });
				}
			}

			this.writeLog(packageName, message, loggerLevel, sessionLogger);
		};

		/**
		 * Executes actions based on the result of a command.
		 *
		 * @param success - A boolean indicating whether the command was successful.
		 * @param resolveCommand - A function to resolve the command with a boolean value.
		 *
		 * @returns A promise that resolves when the actions are completed.
		 */
		const executeOnResult = async (
			success: boolean,
			resolveCommand: (value: boolean) => void,
			upgradeRequiredProjects: McdevUpgradeContext[]
		) => {
			const statusBarIcon = success ? "success" : "error";
			// changes the status bar icon and and color according to the execution result of the command
			const newStatusBarColor = success ? "" : "error";
			const newStatusBarTitle = this.getStatusBarTitle(statusBarIcon, packageName);

			// Sets the message to show in the modal depending on the execution result
			const infoMessage = success
				? MessagesEditor.runningCommandSuccess
				: command === "upgrade"
					? MessagesEditor.projectUpgradeFailure
					: MessagesEditor.runningCommandFailure;

			// Options to be displayed in the modal message
			const infoMessageOptions = ["More Details"];
			this.updateStatusBar(packageName, newStatusBarTitle, newStatusBarColor);

			if (!success)
				// Changes back the status bar icon and backaground color to inital configuration after some time
				Lib.executeAfterDelay(
					() => this.updateStatusBar(packageName, this.getStatusBarTitle("success", packageName), ""),
					ConfigExtension.delayTimeUpdateStatusBar
				);

			// End the VSCE log session – deletes the log file when the command succeeded without errors
			sessionLogger.endSession(success);

			resolveCommand(success);
			// Let progress completion settle before displaying another notification.
			await Promise.resolve();

			// Explicit project guidance replaces the generic result, without retrying the failed operation.
			if (!success && command !== "upgrade" && upgradeRequiredProjects.length) {
				const offeredProjects = new Set<string>();
				for (const context of upgradeRequiredProjects) {
					if (offeredProjects.has(context.projectPath)) continue;
					offeredProjects.add(context.projectPath);
					await this.offerProjectUpgrade(context);
				}
				return;
			}

			// Shows the modal message with the result of the command execution
			const moreDetails = await this.showInformationMessage(
				success ? "info" : "error",
				infoMessage,
				infoMessageOptions
			);
			// if user clicks on 'More Details' button it will open the output channel
			if (moreDetails === "More Details") this.showOuputChannel(packageName);
		};

		// Updates the status bar with the initial configuration
		this.updateStatusBar(packageName, initialStatusBarTitle, "");

		// Execute the commands asynchronously
		// eslint-disable-next-line no-async-promise-executor
		return new Promise(async resolveCommand => {
			// Show progress in the explorer tree view alongside the notification
			let resolveTreeViewProgress = (): void => {};
			const treeViewProgressDone = new Promise<void>(r => {
				resolveTreeViewProgress = r;
			});
			const vscodeWindow = this.vscodeEditor.getWindow();
			vscodeWindow.showViewProgress(
				`${ConfigExtension.extensionName}.explorer`,
				"",
				false,
				() => treeViewProgressDone
			);

			this.activateNotificationProgressBar(
				"",
				true,
				(progress, cancelToken) =>
					// eslint-disable-next-line no-async-promise-executor
					new Promise(async resolveExecute => {
						// Capture the reporter so executeOnOutput can update the popup message
						progressReporter = progress;
						// Show a placeholder message immediately while the command is being prepared
						progress.report({ message: MessagesEditor.runningCommand });
						let success = false;
						let upgradeRequiredProjects: McdevUpgradeContext[] = [];
						try {
							({ success, upgradeRequiredProjects = [] } = await (upgradeContext
								? this.mcdev.executeConfirmedUpgrade(upgradeContext, executeOnOutput, cancelToken)
								: this.executeMcdevCommand(command, executeOnOutput, executeParameters, cancelToken)));
							// Skip cancelled commands; completed failures use the coarse category only.
							if (!cancelToken.isCancellationRequested) {
								trackCommandResult(
									this.telemetryReporter,
									command,
									success,
									Date.now() - commandStartMs
								);
							}
						} catch (error) {
							executeOnOutput({ error: String(error) });
							if (!cancelToken.isCancellationRequested) {
								trackCommandResult(
									this.telemetryReporter,
									command,
									false,
									Date.now() - commandStartMs,
									{ error, errorCategory: "unknown" }
								);
							}
						}
						if (cancelToken.isCancellationRequested) {
							this.writeLog(
								packageName,
								MessagesEditor.runningCommandCancelled(lastRunCommand) +
									(command === "upgrade" ? ` ${MessagesEditor.projectUpgradeFailure}` : ""),
								EnumsExtension.LoggerLevel.INFO,
								sessionLogger
							);
							this.updateStatusBar(packageName, this.getStatusBarTitle("cancel", packageName), "");
							// Reset status bar icon back to default after a delay, same as after an error
							Lib.executeAfterDelay(
								() =>
									this.updateStatusBar(
										packageName,
										this.getStatusBarTitle("success", packageName),
										""
									),
								ConfigExtension.delayTimeUpdateStatusBar
							);
							// End the VSCE log session on cancellation – keep the log file since the command did not succeed
							sessionLogger.endSession(false);
							resolveCommand(false);
						} else {
							resolveTreeViewProgress();
							resolveExecute(success);
							void executeOnResult(success, resolveCommand, upgradeRequiredProjects);
						}
						resolveTreeViewProgress();
						resolveExecute(success);
					})
			);
		});
	}
}
export default DevToolsExtension;
