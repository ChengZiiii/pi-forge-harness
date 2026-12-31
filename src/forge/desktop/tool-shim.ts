import { Type, type TSchema } from "@sinclair/typebox";

export type ToolContext = { sessionID?: string; messageID?: string; abort?: AbortSignal; valid?: () => boolean; ask: (request: { permission: string; patterns: string[]; always: string[]; metadata: Record<string, unknown> }) => Promise<void> };
type Schema = TSchema & { describe(text: string): Schema; optional(): Schema };
function wrap(schema: TSchema): Schema {
  const value = { ...schema } as Schema;
  Object.defineProperties(value, {
    describe: { enumerable: false, value: (text: string) => wrap({ ...value, description: text }) },
    optional: { enumerable: false, value: () => wrap(Type.Optional(value)) },
  });
  return value;
}
const schema = {
  string: () => wrap(Type.String()), number: () => wrap(Type.Number()), boolean: () => wrap(Type.Boolean()), unknown: () => wrap(Type.Unknown()),
  enum: (values: readonly string[]) => wrap(Type.Union(values.map(v => Type.Literal(v)))),
  union: (values: TSchema[]) => wrap(Type.Union(values)),
  array: (value: TSchema) => wrap(Type.Array(value)),
  record: (_key: TSchema, value: TSchema) => wrap(Type.Record(Type.String(), value)),
};
type Definition = { description: string; args: Record<string, Schema>; execute(args: Record<string, any>, ctx: ToolContext): Promise<any> };
export const tool = Object.assign((definition: Definition) => definition, { schema });
