import { defineRule, type ESTree } from "@oxlint/plugins";

const FRAMEWORK_PACKAGE =
  /^(?:react|react-[^/]+|effect|@effect\/[^/]+|better-sqlite3|@t3tools\/(?:provider|secret)-[^/]+)(?:\/|$)/u;
const NODE_BUILTIN =
  /^(?:node:.+|(?:assert|async_hooks|buffer|child_process|cluster|crypto|dgram|diagnostics_channel|dns|events|fs|http|http2|https|inspector|module|net|os|path|perf_hooks|process|querystring|readline|sqlite|stream|string_decoder|timers|tls|tty|url|util|v8|vm|worker_threads|zlib)(?:\/.*)?)$/u;
const SERVER_PATH = /(?:^|\/)apps\/server(?:\/|$)/u;
const MESSAGE =
  "hermes-core is a pure domain package. Receive time, IDs, digests, and storage through its ports; keep React, Effect, Node.js, database, provider, and server code in the packages that call it.";

const isRuntimeImport = (source: string) =>
  FRAMEWORK_PACKAGE.test(source) || NODE_BUILTIN.test(source) || SERVER_PATH.test(source);

export default defineRule({
  meta: {
    type: "problem",
    docs: { description: "Keep packages/hermes-core free of runtime and framework imports." },
  },
  create(context) {
    const checkImport = (source: ESTree.Node | null) => {
      if (source === null) return;
      const value =
        source.type === "Literal"
          ? source.value
          : source.type === "TemplateLiteral" && source.expressions.length === 0
            ? source.quasis[0]?.value.cooked
            : undefined;
      if (typeof value === "string" && isRuntimeImport(value)) {
        context.report({ node: source, message: MESSAGE });
      }
    };

    return {
      ImportDeclaration: (node) => checkImport(node.source),
      ImportExpression: (node) => checkImport(node.source),
      ExportNamedDeclaration: (node) => checkImport(node.source),
      ExportAllDeclaration: (node) => checkImport(node.source),
      TSExternalModuleReference: (node) => checkImport(node.expression),
      TSImportType: (node) => checkImport(node.source),
      CallExpression(node) {
        if (node.callee.type === "Identifier" && node.callee.name === "require") {
          checkImport(node.arguments[0] ?? null);
        }
      },
    };
  },
});
