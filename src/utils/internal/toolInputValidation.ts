import { z } from "zod/v3";
import { BaseErrorCode, McpError } from "../../types-global/errors.js";

export type PublicToolInputIssue = Readonly<{ path: string; message: string }>;
export type PublicToolInputIssues = readonly PublicToolInputIssue[];

// Only frozen diagnostics constructed from an input schema may cross the
// public boundary. An arbitrary McpError (or Bridge response) cannot forge them.
const publicIssues = new WeakSet<object>();

export function isPublicToolInputIssues(
  value: unknown,
): value is PublicToolInputIssues {
  return typeof value === "object" && value !== null && publicIssues.has(value);
}

type InputNode = { schema: z.ZodTypeAny; value: unknown };

// Read caller input without invoking accessors or Proxy traps.
function ownValue(value: unknown, key: string | number): unknown {
  if (value === null || typeof value !== "object") return undefined;
  try {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor && "value" in descriptor ? descriptor.value : undefined;
  } catch {
    return undefined;
  }
}

// A discriminated union selects one declared branch when the input's
// discriminator equals one of its literals; otherwise every branch stays open.
function selectedUnionBranch(
  schema: z.ZodDiscriminatedUnion<string, z.ZodDiscriminatedUnionOption<string>[]>,
  value: unknown,
): z.ZodTypeAny | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const tag = ownValue(value, schema.discriminator);
  // null is a valid literal (z.null()); an absent or non-primitive tag selects nothing.
  if (tag !== null && typeof tag !== "string" && typeof tag !== "number" && typeof tag !== "boolean")
    return undefined;
  return schema.optionsMap.get(tag as z.Primitive);
}

function inputBranches(schema: z.ZodTypeAny, value: unknown): InputNode[] {
  if (schema instanceof z.ZodEffects) return inputBranches(schema.innerType(), value);
  if (schema instanceof z.ZodOptional || schema instanceof z.ZodNullable)
    return inputBranches(schema.unwrap(), value);
  if (schema instanceof z.ZodDefault || schema instanceof z.ZodCatch)
    return inputBranches(schema._def.innerType, value);
  if (schema instanceof z.ZodPipeline) return inputBranches(schema._def.in, value);
  if (schema instanceof z.ZodDiscriminatedUnion) {
    const selected = selectedUnionBranch(schema, value);
    if (selected) return inputBranches(selected, value);
    return schema.options.flatMap((option: z.ZodTypeAny) => inputBranches(option, value));
  }
  if (schema instanceof z.ZodUnion)
    return schema.options.flatMap((option: z.ZodTypeAny) => inputBranches(option, value));
  return [{ schema, value }];
}

function publicIssuePath(
  schema: z.ZodTypeAny,
  input: unknown,
  path: (string | number)[],
): string {
  let branches = inputBranches(schema, input);
  return path
    .slice(0, 32)
    .map((segment) => {
      let declared = branches.length > 0;
      const next: InputNode[] = [];
      for (const { schema: branch, value } of branches) {
        const child = ownValue(value, segment);
        if (
          branch instanceof z.ZodObject &&
          typeof segment === "string" &&
          Object.hasOwn(branch.shape, segment)
        ) {
          next.push(...inputBranches(branch.shape[segment], child));
        } else {
          declared = false;
          if (branch instanceof z.ZodRecord) next.push(...inputBranches(branch.valueSchema, child));
          if (branch instanceof z.ZodArray && typeof segment === "number")
            next.push(...inputBranches(branch.element, child));
        }
      }
      branches = next;
      // Record keys, array indexes and unknown paths are all caller-controlled.
      return declared ? String(segment) : "*";
    })
    .join(".");
}

/** Map input validation only; Zod errors parsing upstream responses stay internal. */
export function parseToolInput<S extends z.ZodTypeAny>(
  schema: S,
  input: unknown,
  authorMessages: ReadonlySet<string>,
): z.output<S> {
  try {
    return schema.parse(input);
  } catch (error) {
    throw toolInputError(schema, input, error, authorMessages);
  }
}

/** The same mapping for schemas with asynchronous refinements. */
export async function parseToolInputAsync<S extends z.ZodTypeAny>(
  schema: S,
  input: unknown,
  authorMessages: ReadonlySet<string>,
): Promise<z.output<S>> {
  try {
    return await schema.parseAsync(input);
  } catch (error) {
    throw toolInputError(schema, input, error, authorMessages);
  }
}

function toolInputError(
  schema: z.ZodTypeAny,
  input: unknown,
  error: unknown,
  authorMessages: ReadonlySet<string>,
): unknown {
  if (!(error instanceof z.ZodError)) return error;
  const issues: PublicToolInputIssues = Object.freeze(
    error.issues.slice(0, 20).map((issue) =>
      Object.freeze({
        path: publicIssuePath(schema, input, issue.path),
        // Zod's default messages can echo enum values and unknown keys. Even
        // custom refinements may interpolate caller content: require a closed
        // author-written message, never copy arbitrary ZodError.message.
        message: authorMessages.has(issue.message)
          ? issue.message
          : "Invalid value for this field.",
      }),
    ),
  );
  publicIssues.add(issues);
  return new McpError(
    BaseErrorCode.VALIDATION_ERROR,
    "Invalid tool arguments.",
    {
      reasonCode: "invalid_tool_arguments",
      validationIssues: issues,
    },
  );
}
