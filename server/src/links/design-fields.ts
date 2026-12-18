import { canonicalJson, sha256Hex } from '../lib/crypto.ts';

type Values = Record<string, unknown>;
interface FieldSpec { id: string; label?: string; type: string; required?: boolean; maxLength?: number; allowUpload?: boolean; assetType?: string }
interface NamedField { id: string; input: FieldSpec; value: unknown }
export interface PhotoRule { formats?: string[]; minWidth?: number; minHeight?: number }
interface DraftFields { inputs: { input: FieldSpec; approved?: string[]; image?: PhotoRule }[] }
export function fieldImageFormats(rule?: PhotoRule): string[] {
  return ['png', 'jpeg', 'webp'].filter(format => !rule?.formats?.length || rule.formats.includes(format));
}
interface RulesSdk {
  designToolPolicy(draft: DraftFields): unknown;
  designSelection(policy: unknown, values: Values): { fixed: Set<string> };
}
const RULES = '@lolly-tools/core/design-tool-v1';
interface FieldsEngine {
  designSessionDraft(inputs: Values): DraftFields | undefined;
  designSessionFields(inputs: Values): NamedField[];
  checkDesignSessionFields(inputs: Values, changes: Values): {inputId?: string; message: string}[];
  fillDesignSession(inputs: Values, changes: Values): Values;
}
const ENGINE = '@lolly/engine';
export async function fieldEngine(): Promise<FieldsEngine> { return import(ENGINE); }
export interface FieldRequest {
  mode: 'review' | 'live';
  ids: string[];
  rulesHash: string;
}

export class FieldRequestError extends Error {
  readonly status: number;
  readonly code?: string;
  constructor(status: number, codeOrMessage: string, maybeMessage?: string) {
    super(maybeMessage ?? codeOrMessage);
    this.status = status;
    if (maybeMessage !== undefined) this.code = codeOrMessage;
  }
}

const hash = (value: unknown): string => sha256Hex(canonicalJson(value ?? null));

/** Only the simple fields a recipient can edit in the form. The rules and layer tree stay on the server. */
export async function editableRequestFields(inputs: Values) {
  const { designSessionDraft, designSessionFields } = await fieldEngine();
  const { designToolPolicy, designSelection } = await import(RULES) as RulesSdk;
  const draft = designSessionDraft(inputs);
  if (!draft) throw new FieldRequestError(409, 'Open Share with rules and add fields to this design first.');
  const fields = designSessionFields(inputs);
  const selection = designSelection(designToolPolicy(draft), Object.fromEntries(fields.map(f => [f.id, f.value])));
  return fields.filter(f => {
    if (selection.fixed.has(f.id) || !/^[a-zA-Z][\w-]{0,79}$/.test(f.id)) return false;
    if (f.input.type === 'text' || f.input.type === 'longtext') return true;
    if (f.input.type !== 'asset' || f.input.allowUpload !== true || f.input.assetType && f.input.assetType !== 'image') return false;
    const authored = draft.inputs.find(a => a.input.id === f.id);
    return !!authored && !authored.approved?.length && fieldImageFormats(authored.image).length > 0;
  });
}

/** At mint, bind the employee's choice to the current layer and rule definitions. */
export async function createFieldRequest(inputs: Values, mode: unknown, ids: unknown): Promise<FieldRequest> {
  if (mode !== 'review' && mode !== 'live') throw new FieldRequestError(400, 'Choose how to receive changes.');
  const fields = await editableRequestFields(inputs);
  if (!Array.isArray(ids) || !ids.length || ids.length > 24 || new Set(ids).size !== ids.length ||
      !ids.every(id => typeof id === 'string' && fields.some(f => f.id === id))) {
    throw new FieldRequestError(400, 'Choose editable text and image fields from the saved design.');
  }
  return { mode, ids: fields.map(f => f.id).filter(id => ids.includes(id)), rulesHash: hash(inputs.__designTool) };
}

/** A changed binding, locked field or removed field needs a fresh invitation. */
export async function requestFields(inputs: Values, scope: FieldRequest) {
  if (hash(inputs.__designTool) !== scope.rulesHash) throw new FieldRequestError(409, 'The designer changed the field rules. Ask for a new link.');
  const fields = (await editableRequestFields(inputs)).filter(f => scope.ids.includes(f.id));
  if (fields.length !== scope.ids.length) throw new FieldRequestError(409, 'The designer changed which fields can be edited. Ask for a new link.');
  return fields;
}

/** Build the proposed patch against the values actually shown to the partner. */
export async function prepareFieldChanges(inputs: Values, scope: FieldRequest, supplied: Values, seen: Values) {
  const fields = await requestFields(inputs, scope);
  const changes: Values = Object.create(null);
  const before: Record<string, string> = Object.create(null);
  for (const [id, value] of Object.entries(supplied)) {
    const field = fields.find(f => f.id === id);
    if (!field) throw new FieldRequestError(400, 'This link does not include that field.');
    if (hash(value) === seen[id]) continue;
    if (seen[id] !== hash(field.value)) throw new FieldRequestError(409, 'This field changed. Reopen the link to see the current value.');
    if (field.input.type !== 'asset' && typeof value !== 'string') throw new FieldRequestError(400, 'Enter text for this field.');
    changes[id] = value;
    before[id] = hash(field.value);
  }
  if (!Object.keys(changes).length) throw new FieldRequestError(400, 'Change a field before sending.');
  const next = await applyFieldChanges(inputs, scope, changes, before);
  return { changes, before, next };
}

/** Apply changed fields to the current master. Unrelated artwork and later edits survive. */
export async function applyFieldChanges(inputs: Values, scope: FieldRequest, changes: Values, before: Record<string, string>): Promise<Values> {
  const { checkDesignSessionFields, fillDesignSession } = await fieldEngine();
  const fields = await requestFields(inputs, scope);
  for (const id of Object.keys(changes)) {
    const field = fields.find(f => f.id === id);
    if (!field || before[id] !== hash(field.value)) throw new FieldRequestError(409, 'This field changed after the response was prepared.');
  }
  const issues = checkDesignSessionFields(inputs, changes).filter(issue => issue.inputId && Object.hasOwn(changes, issue.inputId));
  if (issues.length) throw new FieldRequestError(400, issues.map(i => i.message).join(' '));
  try { return fillDesignSession(inputs, changes); }
  catch { throw new FieldRequestError(400, 'The replacement does not fit the saved design rules.'); }
}

export function fieldValueStamp(value: unknown): string { return hash(value); }
