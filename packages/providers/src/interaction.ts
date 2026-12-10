import { ApprovalInteractionSchema, type ApprovalField, type ApprovalInteraction } from "@entra/contracts";
import { asArray, asString, record, type RpcRecord } from "./stdio-rpc.js";

const blockedForm = { type: "blocked", reason: "The runner requested a form that ENTRA cannot display." } as const;

export function codexQuestions(questions: unknown): ApprovalInteraction {
  const fields = asArray(questions).map((value) => {
    const question = record(value);
    const options = asArray(question.options).map((value) => {
      const option = record(value);
      return { label: option.label, value: option.label, description: option.description };
    });
    return {
      id: question.id, label: asString(question.header) || question.question, description: question.question,
      kind: options.length ? "choice" : "text", options: options.length ? options : undefined,
      required: true, allowOther: question.isOther === true, secret: question.isSecret === true,
    };
  });
  return fields.length ? ApprovalInteractionSchema.safeParse({ type: "form", fields }).data ?? blockedForm : blockedForm;
}

export function elicitationInteraction(params: RpcRecord): ApprovalInteraction {
  if (params.mode === "url") {
    return ApprovalInteractionSchema.safeParse({ type: "url", url: params.url }).data ?? {
      type: "blocked", reason: "The runner supplied an invalid sign-in URL.",
    };
  }
  if (params.mode !== "form" && params.mode !== "openai/form" && params.mode !== "openaiForm") {
    return { type: "blocked", reason: "The runner requires a verification method that ENTRA cannot display." };
  }
  const schema = record(params.requestedSchema);
  if (schema.type !== "object" || !schema.properties) return blockedForm;
  const properties = Object.entries(record(schema.properties));
  const required = asArray(schema.required);
  if (properties.length > 32 || required.some((id) => !Object.hasOwn(record(schema.properties), String(id)))) return blockedForm;
  const fields = properties.map(([id, entry]) => elicitationField(id, record(entry), required.includes(id)));
  return ApprovalInteractionSchema.safeParse({ type: "form", fields }).data ?? blockedForm;
}

function elicitationField(id: string, field: RpcRecord, required: boolean) {
  const common = { id, label: asString(field.title) || id, description: field.description, required, defaultValue: field.default };
  switch (field.type) {
    case "string": {
      const options = elicitationOptions(field, "oneOf");
      if (options.length) return { ...common, kind: "choice", options };
      return { ...common, kind: "text", minimum: field.minLength, maximum: field.maxLength, format: field.format };
    }
    case "array":
      return { ...common, kind: "choices", options: elicitationOptions(record(field.items), "anyOf"),
        minimum: field.minItems, maximum: field.maxItems };
    case "integer":
    case "number":
      return { ...common, kind: field.type satisfies ApprovalField["kind"], minimum: field.minimum, maximum: field.maximum };
    case "boolean": return { ...common, kind: "boolean" };
  }
}

function elicitationOptions(field: RpcRecord, alternatives: "oneOf" | "anyOf") {
  if (Array.isArray(field[alternatives])) return asArray(field[alternatives]).map((entry) => {
    const option = record(entry);
    return { value: option.const, label: option.title ?? option.const };
  });
  const names = asArray(field.enumNames);
  return asArray(field.enum).map((value, index) => ({ value, label: names[index] ?? value }));
}
