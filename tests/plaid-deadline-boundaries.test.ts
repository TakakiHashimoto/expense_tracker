import { expect, it } from "vitest";
import ts from "typescript";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

function files(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => entry.isDirectory()
    ? files(join(directory, entry.name)) : /\.tsx?$/.test(entry.name) ? [join(directory, entry.name)] : []);
}
const providerMethods = new Set(["linkTokenCreate", "itemPublicTokenExchange", "accountsGet", "transactionsSync", "itemGet", "webhookVerificationKeyGet"]);
it("D48 all eight physical provider sites (nine logical uses) pass bounded per-method options", () => {
  let sites = 0;
  for (const file of files("src")) {
    const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
    const walk = (node: ts.Node) => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && providerMethods.has(node.expression.name.text)) {
        sites++;
        expect(node.arguments.length, file).toBe(2);
        let ancestor: ts.Node | undefined = node.parent;
        while (ancestor && !(ts.isCallExpression(ancestor) && ts.isIdentifier(ancestor.expression) && ["providerRequest", "verificationRequest"].includes(ancestor.expression.text))) ancestor = ancestor.parent;
        expect(ancestor, file).toBeDefined();
      }
      if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && ["PlaidApi", "Configuration"].includes(node.expression.text)) {
        expect(file).toBe("src/app/api/plaid/lib/plaid.helper.ts");
      }
      ts.forEachChild(node, walk);
    };
    walk(source);
  }
  expect(sites).toBe(8);
});
it("D48 every Plaid route declares a literal deployment ceiling", () => {
  const routes = files("src/app/api/plaid").filter((file) => file.endsWith("/route.ts"));
  expect(routes).toHaveLength(8);
  for (const file of routes) {
    const source = readFileSync(file, "utf8");
    expect(source).toContain(`export const maxDuration = ${file.includes("/webhook/") ? 15 : 60};`);
    expect(source).toContain("withPlaidErrorBoundary(");
  }
});
it("D29/D48 every route PostgREST builder explicitly disables retries", () => {
  for (const file of files("src/app/api/plaid").filter((file) => file.endsWith("/route.ts"))) {
    const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
    const walk = (node: ts.Node) => {
      if (ts.isAwaitExpression(node) && /\.from\(|\.rpc\(/.test(node.expression.getText(source))) {
        expect(node.expression.getText(source), file).toContain(".retry(false)");
        expect(node.expression.getText(source), file).toMatch(/^(preparation|commit)\(/);
      }
      ts.forEachChild(node, walk);
    };
    walk(source);
  }
});
