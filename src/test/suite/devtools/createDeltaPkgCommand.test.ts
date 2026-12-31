import * as assert from "assert";
import DevToolsExtension from "../../../devtools/index";
import { MessagesEditor } from "@messages";

suite("Create Delta Package command", () => {
	/** Runs the handler with prepared answers and returns what would be executed. */
	async function run(range: string | undefined, purgeChoice: string | undefined) {
		const executed: unknown[][] = [];
		const questions: string[] = [];
		const extension = Object.assign(Object.create(DevToolsExtension.prototype), {
			vscodeEditor: { getWorkspace: () => ({ getWorkspaceFsPath: () => "/project" }) },
			requestInputText: async () => range,
			requestInputWithOptions: async (_options: string[], prompt: string) => {
				questions.push(prompt);
				return purgeChoice;
			},
			executeCommand: (...parameters: unknown[]) => executed.push(parameters)
		});
		await extension.handleCreateDeltaPkgCommand();
		return { executed, questions };
	}

	test("asks whether to clear the deploy folder and passes a yes on", async () => {
		const { executed, questions } = await run("main", MessagesEditor.buildPurgeOptionYes);
		assert.deepStrictEqual(questions, [MessagesEditor.buildPurgePrompt]);
		assert.deepStrictEqual(executed, [["createDeltaPkg", { range: "main", projectPath: "/project", purge: true }]]);
	});

	test("passes a no on", async () => {
		const { executed } = await run("main", MessagesEditor.buildPurgeOptionNo);
		assert.deepStrictEqual(executed, [
			["createDeltaPkg", { range: "main", projectPath: "/project", purge: false }]
		]);
	});

	test("runs nothing when the question is dismissed", async () => {
		const { executed } = await run("main", undefined);
		assert.deepStrictEqual(executed, []);
	});

	for (const range of [undefined, "", "   "]) {
		test(`asks nothing further when the range is ${JSON.stringify(range)}`, async () => {
			const { executed, questions } = await run(range, MessagesEditor.buildPurgeOptionYes);
			assert.deepStrictEqual(questions, []);
			assert.deepStrictEqual(executed, []);
		});
	}

	test("removes spaces around the range", async () => {
		const { executed } = await run(" main ", MessagesEditor.buildPurgeOptionNo);
		assert.deepStrictEqual(executed, [
			["createDeltaPkg", { range: "main", projectPath: "/project", purge: false }]
		]);
	});
});
