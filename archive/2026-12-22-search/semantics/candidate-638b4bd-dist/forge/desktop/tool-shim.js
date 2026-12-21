import { Type } from "@sinclair/typebox";
function wrap(schema) {
    const value = { ...schema };
    Object.defineProperties(value, {
        describe: { enumerable: false, value: (text) => wrap({ ...value, description: text }) },
        optional: { enumerable: false, value: () => wrap(Type.Optional(value)) },
    });
    return value;
}
const schema = {
    string: () => wrap(Type.String()), number: () => wrap(Type.Number()), boolean: () => wrap(Type.Boolean()), unknown: () => wrap(Type.Unknown()),
    enum: (values) => wrap(Type.Union(values.map(v => Type.Literal(v)))),
    array: (value) => wrap(Type.Array(value)),
    record: (_key, value) => wrap(Type.Record(Type.String(), value)),
};
export const tool = Object.assign((definition) => definition, { schema });
