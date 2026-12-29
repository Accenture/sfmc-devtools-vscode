import * as assert from "assert";
import AdminCommands from "../../../devtools/commands/admin";

suite("AdminCommands", () => {
	let cmd: AdminCommands;
	setup(() => {
		cmd = new AdminCommands();
	});

	test("commandsList includes explainTypes", () => {
		assert.ok(cmd.commandsList().includes("explainTypes"));
	});

	test("explainTypes returns alias 'et'", () => {
		const result = cmd.explainTypes({ projectPath: "/project" });
		assert.strictEqual(result.alias, "et");
	});

	test("explainTypes includes --json flag", () => {
		const result = cmd.explainTypes({ projectPath: "/project" });
		assert.ok(result.config[0][0].includes("--json"));
	});

	test("explainTypes includes project path", () => {
		const result = cmd.explainTypes({ projectPath: "/myProject" });
		assert.strictEqual(result.config[0][1], "/myProject");
	});

	test("explainTypes throws when projectPath is missing", () => {
		assert.throws(() => cmd.explainTypes({}), /\[admin_explainTypes\]/);
	});

	test("createDeltaPkg with purge true includes --purge", () => {
		const result = cmd.run("createDeltaPkg", { range: "main", projectPath: "/project", purge: true });
		assert.strictEqual(result.alias, "cdp");
		assert.deepStrictEqual(result.config, [["--range main --y --noLogColors --purge", "/project"]]);
	});

	test("createDeltaPkg with purge false includes --no-purge", () => {
		const result = cmd.run("createDeltaPkg", { range: "main", projectPath: "/project", purge: false });
		assert.deepStrictEqual(result.config, [["--range main --y --noLogColors --no-purge", "/project"]]);
	});

	test("createDeltaPkg without purge defaults to --no-purge, so mcdev never waits for an answer", () => {
		const result = cmd.run("createDeltaPkg", { range: "a..b", projectPath: "/project" });
		assert.deepStrictEqual(result.config, [["--range a..b --y --noLogColors --no-purge", "/project"]]);
	});

	test("run dispatches to explainTypes", () => {
		const result = cmd.run("explainTypes", { projectPath: "/project" });
		assert.strictEqual(result.alias, "et");
	});

	test("run returns empty config for unknown command", () => {
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		const result = cmd.run("unknown" as any, {});
		assert.strictEqual(result.alias, "");
		assert.strictEqual(result.config.length, 0);
	});
});
