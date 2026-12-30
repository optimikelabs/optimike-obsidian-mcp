import path from "node:path";
import ts from "typescript";

const relative = (root, file) => path.relative(root, file).replaceAll("\\", "/");

/**
 * Every reason code the server source can put in a refusal, resolved with the
 * type checker: `reasonCode` in any object literal, `reason` in the details of
 * a `new McpError(...)` or of a function that hands them to one.
 * A parameter is followed to its call sites, so
 * `fail("...", "canvas_node_missing")` counts, as does a prefix joined to a
 * closed set. `unresolved` lists the expressions whose value is not a closed
 * set of strings; callers must account for each of them.
 */
export function emittedReasonCodes(root, { skip = [] } = {}) {
  const { config } = ts.readConfigFile(path.join(root, "tsconfig.json"), ts.sys.readFile);
  const { fileNames, options } = ts.parseJsonConfigFileContent(config, ts.sys, root);
  const program = ts.createProgram(fileNames, { ...options, noEmit: true, incremental: false });
  const checker = program.getTypeChecker();
  const source = program.getSourceFiles().filter((file) =>
    !file.isDeclarationFile && relative(root, file.fileName).startsWith("src/") &&
    !skip.includes(relative(root, file.fileName)));

  const emissions = [];
  // Indexed by callee name: resolving the signature of every call is slow.
  const callsByName = new Map();
  const visit = (node) => {
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const name = calleeName(node.expression);
      callsByName.set(name, [...(callsByName.get(name) ?? []), node]);
    }
    if (ts.isNewExpression(node) && node.expression.getText() === "SaveJournalAlertsError")
      emissions.push(node.arguments[0]);
    if ((ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) && ts.isObjectLiteralExpression(node.parent)) {
      const name = ts.isComputedPropertyName(node.name) ? undefined : node.name.text;
      if (name === "reasonCode" || (name === "reason" && reachesMcpError(node, checker)))
        emissions.push(ts.isPropertyAssignment(node) ? node.initializer : node.name);
    }
    ts.forEachChild(node, visit);
  };
  source.forEach(visit);

  const codes = new Map();
  const unresolved = new Set();
  /** Closed string values of an expression, or undefined when one part is open. */
  const values = (expression, seen) => {
    const all = (parts) => {
      const sets = parts.map((part) => values(part, seen));
      return sets.includes(undefined) ? undefined : sets.flat();
    };
    const joined = (parts) => parts.reduce((prefixes, part) =>
      prefixes && part && prefixes.flatMap((prefix) => part.map((value) => prefix + value)), [""]);
    if (ts.isParenthesizedExpression(expression) || ts.isAsExpression(expression) || ts.isNonNullExpression(expression))
      return values(expression.expression, seen);
    if (ts.isConditionalExpression(expression)) return all([expression.whenTrue, expression.whenFalse]);
    if (ts.isBinaryExpression(expression)) {
      if (expression.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) return all([expression.left, expression.right]);
      if (expression.operatorToken.kind === ts.SyntaxKind.PlusToken)
        return joined([values(expression.left, seen), values(expression.right, seen)]);
    }
    if (ts.isTemplateExpression(expression))
      return joined([[expression.head.text], ...expression.templateSpans.flatMap((span) =>
        [values(span.expression, seen), [span.literal.text]])]);
    if (ts.isCallExpression(expression) && ts.isPropertyAccessExpression(expression.expression) &&
      expression.expression.name.text === "toUpperCase")
      return values(expression.expression.expression, seen)?.map((value) => value.toUpperCase());
    const symbol = ts.isShorthandPropertyAssignment(expression.parent)
      ? checker.getShorthandAssignmentValueSymbol(expression.parent) : checker.getSymbolAtLocation(expression);
    const type = ts.isShorthandPropertyAssignment(expression.parent)
      ? checker.getTypeOfSymbolAtLocation(symbol, expression) : checker.getTypeAtLocation(expression);
    const members = (type.isUnion() ? type.types : [type]).filter((member) =>
      !(member.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null)));
    if (members.every((member) => member.isStringLiteral())) return members.map(({ value }) => value);

    const declaration = symbol?.valueDeclaration;
    if (!declaration || seen.has(declaration)) return undefined;
    const next = new Set([...seen, declaration]);
    if (ts.isVariableDeclaration(declaration) && declaration.initializer && declaration.parent.flags & ts.NodeFlags.Const)
      return values(declaration.initializer, next);
    if (!ts.isParameter(declaration)) return undefined;
    const owner = ts.isConstructorDeclaration(declaration.parent) ? declaration.parent.parent : declaration.parent;
    const calls = (callsByName.get((owner.name ?? owner.parent?.name)?.getText()) ?? []).filter((call) =>
      checker.getResolvedSignature(call)?.declaration === declaration.parent);
    const given = calls.map((call) => call.arguments?.[declaration.parent.parameters.indexOf(declaration)]).filter(Boolean);
    if (declaration.initializer) given.push(declaration.initializer);
    if (!given.length) return undefined;
    // Report an open call argument at its own site; keep the closed ones.
    return given.flatMap((argument) => {
      const closed = values(argument, next);
      if (!closed) open(argument);
      return closed ?? [];
    });
  };
  const open = (expression) => unresolved.add(
    `${relative(root, expression.getSourceFile().fileName)}: ${expression.getText().replace(/\s+/gu, " ")}`);
  for (const expression of emissions) {
    const closed = values(expression, new Set());
    if (!closed) open(expression);
    const file = expression.getSourceFile();
    const site = `${relative(root, file.fileName)}:${file.getLineAndCharacterOfPosition(expression.getStart()).line + 1}`;
    for (const code of closed ?? []) codes.set(code, (codes.get(code) ?? new Set()).add(site));
  }
  return { codes, unresolved };
}

function calleeName(expression) {
  return ts.isPropertyAccessExpression(expression) ? expression.name.text : expression.getText();
}

function reachesMcpError(node, checker) {
  for (let child = node, parent = node.parent; parent && !ts.isStatement(parent); child = parent, parent = parent.parent) {
    if (ts.isNewExpression(parent) && parent.expression.getText() === "McpError") return true;
    if (!ts.isCallExpression(parent) || !parent.arguments.includes(child)) continue;
    const callee = checker.getResolvedSignature(parent)?.declaration;
    const parameter = callee?.parameters[parent.arguments.indexOf(child)];
    if (parameter && callee.body && handsToMcpError(callee.body, checker.getSymbolAtLocation(parameter.name), checker)) return true;
  }
  return false;
}

/** `new McpError(code, message, details)` or `{ ...details }` with this parameter. */
function handsToMcpError(body, parameter, checker) {
  const uses = (node) => (ts.isIdentifier(node) && checker.getSymbolAtLocation(node) === parameter) ||
    ts.forEachChild(node, uses) === true;
  const visit = (node) => (ts.isNewExpression(node) && node.expression.getText() === "McpError" &&
    node.arguments?.slice(2).some(uses)) || ts.forEachChild(node, visit) === true;
  return visit(body);
}
