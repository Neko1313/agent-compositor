import { types } from 'node:util';
import type { WorkflowCondition, WorkflowStagePlan } from './plan.js';

export const WORKFLOW_SCRIPT_MAX_LENGTH = 64000;
const MAX_STAGE_PROMPT = 16000;
const MAX_STAGES = 500;
const MAX_BRANCH_DEPTH = 32;
const MAX_MATCH = 2000;
const MAX_ARGS_DEPTH = 32;
const MAX_ARGS_NODES = 50000;
const MAX_ARGS_TEXT = 262144;
const LINE_BREAK = /[\r\n\u2028\u2029]/u;
const NON_DISPLAY = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const RESERVED_BINDINGS = new Set([
    'agent', 'args', 'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default',
    'delete', 'do', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'for', 'function', 'if',
    'implements', 'import', 'in', 'instanceof', 'interface', 'let', 'new', 'null', 'package', 'parallel',
    'phase', 'pipeline', 'private', 'protected', 'public', 'return', 'static', 'super', 'switch', 'this',
    'throw', 'true', 'try', 'typeof', 'var', 'void', 'while', 'with', 'workflow', 'yield',
]);
const FORBIDDEN_PROPERTIES = new Set(['__proto__', 'prototype', 'constructor']);
const ESCAPES: Readonly<Record<string, string>> = {
    '"': '"', "'": "'", '`': '`', '\\': '\\', '/': '/', '$': '$',
    n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v',
};

interface StageOptions {
    label?: string;
    profile?: string;
    phase?: string;
}

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Values = ReadonlyMap<string, Json>;
type Selector = (values: Values) => Json;
type TextExpression = (values: Values) => string;
type StageOptionsExpression = (values: Values) => StageOptions;
type StageExpression = (dependsOn: string[], values: Values) => string;
interface Callback {
    parameters: string[];
    stage: StageExpression;
}

function snapshotArgs(input: unknown): Json | undefined {
    if (input === undefined) return;
    let nodes = 0, text = 0;
    const invalid = () => { throw Error('Workflow args must be finite plain JSON without accessors, cycles, or non-JSON values'); };
    const chargeText = (value: string) => {
        text += value.length;
        if (text > MAX_ARGS_TEXT) throw Error('Workflow args exceed the text limit');
        return value;
    };
    const seen = new Set<object>();
    const copy = (value: unknown, depth: number): Json => {
        if (++nodes > MAX_ARGS_NODES || depth > MAX_ARGS_DEPTH) throw Error('Workflow args exceed the nesting or item limit');
        if (value === null || typeof value === 'boolean') return value;
        if (typeof value === 'string') return chargeText(value);
        if (typeof value === 'number' && Number.isFinite(value)) return value;
        if (typeof value !== 'object' || value === null || types.isProxy(value) || seen.has(value)) return invalid();
        seen.add(value);
        const array = Array.isArray(value);
        const prototype: unknown = Object.getPrototypeOf(value);
        if (!array && prototype !== Object.prototype && prototype !== null) return invalid();
        if (array && value.length > MAX_ARGS_NODES) throw Error('Workflow args exceed the item limit');
        const entries = Object.getOwnPropertyDescriptors(value);
        const keys = Reflect.ownKeys(entries);
        const data = (key: string): Json => {
            const entry = Object.hasOwn(entries, key) ? entries[key] : undefined;
            if (!entry?.enumerable || !Object.hasOwn(entry, 'value')) return invalid();
            return copy(entry.value, depth + 1);
        };
        const mapped: Json = array
            ? keys.length === value.length + 1 ? Array.from({ length: value.length }, (_, i) => data(String(i))) : invalid()
            : Object.fromEntries(keys.map(key => {
                if (typeof key !== 'string') return invalid();
                return [chargeText(key), data(key)];
            }));
        seen.delete(value);
        return mapped;
    };
    return copy(input, 0);
}

/** Parse a fixed JavaScript-shaped grammar into data. No script code is executed. */
export function compileWorkflowScript(source: unknown, maxStages = MAX_STAGES, args?: unknown): WorkflowStagePlan[] {
    if (typeof source !== 'string' || source.length > WORKFLOW_SCRIPT_MAX_LENGTH)
        throw Error(`Workflow script must be a string of at most ${WORKFLOW_SCRIPT_MAX_LENGTH} characters`);
    if (!Number.isInteger(maxStages) || maxStages < 1 || maxStages > MAX_STAGES)
        throw Error(`Workflow script maxStages must be 1 to ${MAX_STAGES}`);
    return new ScriptParser(source, maxStages, snapshotArgs(args)).compile();
}

class ScriptParser {
    private offset = 0;
    private phase?: string;
    private frontier: string[] = [];
    private conditions: WorkflowCondition[] = [];
    private readonly scopes: Map<string, string>[] = [new Map()];
    private readonly stages: WorkflowStagePlan[] = [];
    private readonly baseValues = new Map<string, Json>();

    constructor(private readonly source: string, private readonly maxStages: number, args: Json | undefined) {
        if (args !== undefined) this.baseValues.set('args', args);
    }

    compile(): WorkflowStagePlan[] {
        this.readStatements(false);
        if (!this.stages.length) this.fail('at least one agent stage is required');
        return this.stages;
    }

    private readStatements(inBlock: boolean) {
        let firstStatement = !inBlock;
        while (true) {
            this.skipTrivia();
            if (inBlock && this.take('}')) return;
            if (this.offset === this.source.length) {
                if (inBlock) this.fail('expected a closing brace');
                return;
            }
            if (this.take(';')) {
                firstStatement = false;
                continue;
            }
            const name = this.readWord();
            if (firstStatement && name === 'export') this.readMetadata();
            else if (name === 'phase') this.readPhase();
            else if (name === 'await') this.readAwait();
            else if (name === 'const') this.readBinding();
            else if (name === 'if') this.readIf();
            else this.fail('expected phase, await, const agent result, or if');
            firstStatement = false;
            if (name !== 'if') this.endStatement(inBlock);
        }
    }

    private readMetadata() {
        if (this.readWord() !== 'const' || this.readWord() !== 'meta') this.fail('expected export const meta');
        this.require('=');
        this.require('{');
        const fields = this.readProperties('metadata field', name => {
            if (name === 'phases') this.readList(() => this.readMetadataPhase());
            else if (name === 'name' || name === 'description') {
                if (!this.readString(`meta.${name}`).trim()) this.fail(`meta.${name} must be non-empty`);
            } else if (name === 'title' || name === 'whenToUse') this.readString(`meta.${name}`);
            else this.fail(`unknown metadata field ${name}`);
        });
        if (!fields.has('name') || !fields.has('description')) this.fail('metadata requires name and description');
    }

    private readMetadataPhase() {
        if (!this.take('{')) {
            this.readDisplayLabel('Metadata phase title', 64);
            return;
        }
        const fields = this.readProperties('metadata phase field', name => {
            if (name === 'title') this.readDisplayLabel('Metadata phase title', 64);
            else if (name === 'detail' || name === 'model') this.readString(`Metadata phase ${name}`);
            else this.fail(`unknown metadata phase field ${name}`);
        });
        if (!fields.has('title')) this.fail('metadata phase requires a title');
    }

    private readPhase() {
        this.require('(');
        this.phase = this.readDisplayLabel('Phase', 64);
        this.take(',');
        this.require(')');
    }

    private readAwait() {
        const name = this.readWord();
        if (name === 'agent') {
            this.frontier = [this.readAgent(this.frontier)];
            return;
        }
        if (name === 'workflow') {
            this.frontier = [this.readWorkflow(this.frontier)];
            return;
        }
        if (name !== 'parallel' && name !== 'pipeline') this.fail('expected agent, parallel, pipeline, or workflow after await');
        this.require('(');
        this.skipTrivia();
        if (this.source[this.offset] !== '[') {
            const lanes = this.readArgumentLanes(name);
            if (lanes.length) this.frontier = lanes;
            return;
        }
        const tails = this.readList(() => {
            if (name === 'pipeline') return this.readPipelineChain();
            if (this.take('(')) {
                this.require(')');
                this.require('=>');
            }
            const operation = this.readWord();
            if (operation === 'agent') return this.readAgent(this.frontier);
            if (operation === 'workflow') return this.readWorkflow(this.frontier);
            return this.fail('parallel entries must declare agent(...) or workflow(...)');
        });
        this.take(',');
        this.require(')');
        if (tails.length) this.frontier = tails;
    }

    private readArgumentLanes(operation: 'parallel' | 'pipeline') {
        const selection = this.readSelector(new Set(['args']), operation === 'parallel');
        const callbacks: Callback[] = [];
        if (operation === 'parallel') {
            this.require('.');
            if (this.readWord() !== 'map') this.fail('parallel requires args.map(...) or an array selector ending in .map(...)');
            this.require('(');
            callbacks.push(this.readCallback(2, false, true));
            this.take(',');
            this.require(')');
            this.take(',');
        } else {
            while (this.take(',')) {
                this.skipTrivia();
                if (this.source[this.offset] === ')') break;
                callbacks.push(this.readCallback(3, callbacks.length > 0));
            }
            if (!callbacks.length) this.fail('pipeline needs at least one stage callback');
        }
        this.require(')');
        const items = selection(this.baseValues);
        if (!Array.isArray(items)) this.fail(`${operation} requires a JSON array from args`);
        if (items.length * callbacks.length > this.maxStages - this.stages.length) {
            this.fail(`the script exceeds the ${this.maxStages}-stage limit`);
        }
        return items.map((item, index) => {
            let dependsOn = this.frontier;
            for (const { parameters, stage } of callbacks) {
                const values = new Map(this.baseValues);
                const inputs = operation === 'parallel' ? [item, index] : [item, item, index];
                parameters.forEach((parameter, position) => values.set(parameter, inputs[position]));
                dependsOn = [stage(dependsOn, values)];
            }
            return dependsOn[0];
        });
    }

    private readCallback(maxParameters: number, hasPreviousOutput: boolean, allowThunk = false): Callback {
        this.takeWord('async');
        const parameters: string[] = [];
        if (this.take('(')) {
            while (!this.take(')')) {
                parameters.push(this.readWord());
                if (!this.take(',')) {
                    this.require(')');
                    break;
                }
            }
        } else parameters.push(this.readWord());
        if (parameters.length > maxParameters) this.fail(`callback accepts up to ${maxParameters} parameters`);
        if (new Set(parameters).size !== parameters.length || parameters.some(name => RESERVED_BINDINGS.has(name))) {
            this.fail('callback parameter names must be unique and cannot shadow workflow bindings');
        }
        this.require('=>');
        if (allowThunk) {
            const asyncThunk = this.takeWord('async');
            if (asyncThunk) this.require('(');
            if (asyncThunk || this.take('(')) {
                this.require(')');
                this.require('=>');
            }
        }
        const roots = new Set(['args', ...parameters]);
        const previousOutput = hasPreviousOutput ? parameters[0] : undefined;
        const operation = this.readWord();
        if (operation === 'agent') return { parameters, stage: this.readAgentExpression(roots, previousOutput) };
        if (operation === 'workflow') return { parameters, stage: this.readWorkflowExpression(roots, previousOutput) };
        return this.fail('callback body must declare agent(...) or workflow(...)');
    }

    private readWorkflow(dependsOn: string[]) {
        return this.readWorkflowExpression(new Set(['args']))(dependsOn, this.baseValues);
    }

    private readWorkflowExpression(roots: ReadonlySet<string>, previousOutput?: string): StageExpression {
        this.require('(');
        const name = this.readString('Workflow name');
        if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(name)) this.fail('expected a saved workflow name of up to 64 lowercase letters, digits and hyphens');
        let input: TextExpression | undefined;
        if (this.take(',')) {
            this.skipTrivia();
            if (this.source[this.offset] !== ')') {
                input = this.readTextExpression('Workflow input', roots, previousOutput);
                this.take(',');
            }
        }
        this.require(')');
        return (dependsOn, values) => {
            const body = input?.(values);
            if (body !== undefined && body.length > 2000) this.fail('workflow input exceeds 2000 characters');
            return this.addStage(`Run workflow ${name}`, {}, dependsOn, { name, ...(body === undefined ? {} : { input: body }) });
        };
    }

    private readBinding() {
        const name = this.readWord();
        const scope = this.scopes.at(-1)!;
        if (RESERVED_BINDINGS.has(name)) this.fail(`invalid agent result name ${name}`);
        if (this.scopes.some(binding => binding.has(name))) this.fail(`duplicate agent result ${name}`);
        this.require('=');
        if (this.readWord() !== 'await' || this.readWord() !== 'agent') this.fail('expected const name = await agent(...)');
        const id = this.readAgent(this.frontier);
        scope.set(name, id);
        this.frontier = [id];
    }

    private readIf() {
        if (this.conditions.length === MAX_BRANCH_DEPTH) this.fail(`branches may nest up to ${MAX_BRANCH_DEPTH} levels`);
        this.require('(');
        const negate = this.take('!');
        const name = this.readWord();
        const stage = [...this.scopes].reverse().find(scope => scope.has(name))?.get(name);
        if (!stage) this.fail(`unknown agent result ${name}`);
        this.require('.');
        if (this.readWord() !== 'includes') this.fail('a branch condition must use result.includes(...)');
        this.require('(');
        const includes = this.readString('Condition substring');
        if (!includes.length || includes.length > MAX_MATCH) this.fail(`condition substring must be 1 to ${MAX_MATCH} characters`);
        this.require(')');
        this.require(')');

        const incoming = this.frontier;
        const matched = this.readBranch({ stage, includes, ...(negate ? { negate: true } : {}) }, incoming);
        const unmatched = this.takeWord('else')
            ? this.readBranch({ stage, includes, ...(!negate ? { negate: true } : {}) }, incoming, true)
            : incoming;
        this.frontier = [...new Set([...matched, ...unmatched])];
    }

    private readBranch(condition: WorkflowCondition, incoming: string[], allowElseIf = false) {
        const phase = this.phase;
        this.frontier = incoming;
        this.conditions.push(condition);
        this.scopes.push(new Map());
        if (allowElseIf && this.takeWord('if')) this.readIf();
        else {
            this.require('{');
            this.readStatements(true);
        }
        this.scopes.pop();
        this.conditions.pop();
        this.phase = phase;
        return this.frontier;
    }

    private readPipelineChain() {
        let dependsOn = this.frontier;
        const chain = this.readList(() => {
            const prompt = this.readTextExpression('Agent prompt', new Set(['args']));
            const id = this.addStage(prompt(this.baseValues), {}, dependsOn);
            dependsOn = [id];
            return id;
        });
        const tail = chain.at(-1);
        if (!tail) this.fail('each pipeline chain needs at least one literal prompt');
        return tail;
    }

    private readAgent(dependsOn: string[]) {
        return this.readAgentExpression(new Set(['args']))(dependsOn, this.baseValues);
    }

    private readAgentExpression(roots: ReadonlySet<string>, previousOutput?: string): StageExpression {
        this.require('(');
        const prompt = this.readTextExpression('Agent prompt', roots, previousOutput);
        let options: StageOptionsExpression | undefined;
        if (this.take(',') && this.take('{')) {
            options = this.readAgentOptions(roots, previousOutput);
            this.take(',');
        }
        this.require(')');
        return (dependsOn, values) => this.addStage(prompt(values), options?.(values) ?? {}, dependsOn);
    }

    private readAgentOptions(roots: ReadonlySet<string>, previousOutput?: string): StageOptionsExpression {
        const options: Partial<Record<keyof StageOptions, TextExpression>> = {};
        this.readProperties('agent option', name => {
            if (name !== 'label' && name !== 'profile' && name !== 'phase') this.fail('agent options must be label, profile, or phase');
            options[name] = this.readTextExpression(name, roots, previousOutput);
        });
        return values => Object.fromEntries(Object.entries(options).map(([key, evaluate]) =>
            [key, this.ensureDisplayLabel(evaluate(values), key, key === 'phase' ? 64 : 120)]));
    }

    private readProperties(label: string, field: (name: string) => void) {
        const fields = new Set<string>();
        while (!this.take('}')) {
            const next = this.source[this.offset];
            const name = next === '"' || next === "'" ? this.readString(label) : this.readWord();
            if (fields.has(name)) this.fail(`duplicate ${label} ${name}`);
            fields.add(name);
            this.require(':');
            field(name);
            if (!this.take(',')) {
                this.require('}');
                break;
            }
        }
        return fields;
    }

    private addStage(prompt: string, options: StageOptions, dependsOn: string[], workflow?: WorkflowStagePlan['workflow']) {
        if (!prompt.trim() || prompt.length > MAX_STAGE_PROMPT)
            this.fail(`agent prompt must contain 1 to ${MAX_STAGE_PROMPT} characters`);
        if (this.stages.length === this.maxStages) this.fail(`the script exceeds the ${this.maxStages}-stage limit`);
        const id = `stage-${this.stages.length + 1}`;
        const phase = options.phase ?? this.phase;
        this.stages.push({
            id, prompt, dependsOn: [...new Set([...dependsOn, ...this.conditions.map(condition => condition.stage)])],
            ...(options.label ? { title: options.label } : {}),
            ...(options.profile ? { profile: options.profile } : {}),
            ...(phase ? { phase } : {}),
            ...(this.conditions.length ? { conditions: [...this.conditions] } : {}),
            ...(workflow ? { workflow } : {}),
        });
        return id;
    }

    private readList<T>(item: () => T): T[] {
        this.require('[');
        const values: T[] = [];
        while (!this.take(']')) {
            values.push(item());
            if (!this.take(',')) {
                this.require(']');
                break;
            }
        }
        return values;
    }

    private readDisplayLabel(label: string, maxLength: number) {
        return this.ensureDisplayLabel(this.readString(label), label, maxLength);
    }

    private ensureDisplayLabel(value: string, label: string, maxLength: number) {
        if (!value || value !== value.trim() || value.length > maxLength || NON_DISPLAY.test(value))
            this.fail(`${label} must be a readable single-line string of 1 to ${maxLength} characters`);
        return value;
    }

    private readSelector(roots: ReadonlySet<string>, beforeMap = false, previousOutput?: string): Selector {
        const root = this.readWord();
        if (root === previousOutput) {
            this.fail('pipeline model output is available in the dependency results, not in script interpolation');
        }
        if (!roots.has(root)) this.fail(`unknown JSON argument or callback parameter ${root}`);
        const keys: string[] = [];
        while (true) {
            if (this.take('.')) {
                const dot = this.offset - 1, key = this.readWord();
                if (beforeMap && key === 'map' && this.take('(')) {
                    this.offset = dot;
                    break;
                }
                keys.push(key);
            } else if (this.take('[')) {
                this.skipTrivia();
                if (this.source[this.offset] === '"' || this.source[this.offset] === "'") {
                    keys.push(this.readString('JSON property'));
                } else {
                    const index = /^(?:0|[1-9]\d*)/u.exec(this.source.slice(this.offset));
                    if (!index) this.fail('JSON selector brackets require a quoted property or a non-negative integer');
                    keys.push(index[0]);
                    this.offset += index[0].length;
                }
                this.require(']');
            } else break;
            if (FORBIDDEN_PROPERTIES.has(keys.at(-1)!)) this.fail('unsafe JSON property selector');
        }
        return values => {
            let value = values.get(root);
            if (value === undefined) this.fail(`workflow args are required to select ${root}`);
            for (const key of keys) {
                if (typeof value !== 'object' || value === null || (Array.isArray(value) && !/^(?:0|[1-9]\d*)$/u.test(key)) || !Object.hasOwn(value, key)) {
                    this.fail(`JSON selector ${root} has no own data property ${JSON.stringify(key)}`);
                }
                value = (value as Record<string, Json>)[key];
            }
            return value;
        };
    }

    private readTextExpression(label: string, roots: ReadonlySet<string>, previousOutput?: string): TextExpression {
        this.skipTrivia();
        if (/["'`]/u.test(this.source[this.offset] ?? '')) return this.readTextLiteral(label, roots, previousOutput);
        const select = this.readSelector(roots, false, previousOutput);
        return values => this.scalarText(select(values), label);
    }

    private scalarText(value: Json, label: string): string {
        if (value !== null && typeof value === 'object') this.fail(`${label} requires a scalar JSON value`);
        return String(value);
    }

    private readString(label: string): string {
        return this.readTextLiteral(label)(this.baseValues);
    }

    private readTextLiteral(label: string, roots?: ReadonlySet<string>, previousOutput?: string): TextExpression {
        this.skipTrivia();
        const quote = this.source[this.offset];
        if (quote !== '"' && quote !== "'" && quote !== '`') this.fail(`${label} must be a string literal`);
        this.offset++;
        const parts: (string | Selector)[] = [];
        let value = '';
        while (this.offset < this.source.length) {
            const character = this.source[this.offset++];
            if (character === quote) {
                if (!parts.length) return () => value;
                parts.push(value);
                return values => {
                    let result = '';
                    for (const part of parts) {
                        const text = typeof part === 'string' ? part : this.scalarText(part(values), label);
                        if (result.length + text.length > MAX_STAGE_PROMPT) {
                            this.fail(`${label} interpolation exceeds ${MAX_STAGE_PROMPT} characters`);
                        }
                        result += text;
                    }
                    return result;
                };
            }
            if (character === '\\') value += this.readEscape();
            else {
                if (quote === '`' && character === '$' && this.source[this.offset] === '{') {
                    if (!roots) this.fail('template interpolation is unsupported in this literal');
                    this.offset++;
                    parts.push(value, this.readSelector(roots, false, previousOutput));
                    this.require('}');
                    value = '';
                    continue;
                }
                if (quote !== '`' && LINE_BREAK.test(character)) this.fail('unescaped line break in string literal');
                value += character;
            }
        }
        return this.fail('unterminated string literal');
    }

    private readEscape(): string {
        const escape = this.source[this.offset++];
        if (escape === 'u' || escape === 'x') {
            const isCodePoint = escape === 'u' && this.source[this.offset] === '{';
            const tail = this.source.slice(this.offset);
            const match = isCodePoint ? /^\{([a-f\d]{1,6})\}/iu.exec(tail)
                : (escape === 'u' ? /^([a-f\d]{4})/iu : /^([a-f\d]{2})/iu).exec(tail);
            if (!match) this.fail('invalid Unicode escape');
            const value = Number.parseInt(match[1], 16);
            if (value > 0x10ffff) this.fail('Unicode escape is out of range');
            this.offset += match[0].length;
            return String.fromCodePoint(value);
        }
        if (escape && Object.hasOwn(ESCAPES, escape)) return ESCAPES[escape];
        return this.fail('unsupported string escape');
    }

    private readWord() {
        this.skipTrivia();
        const match = /^[a-z_$][\w$]*/iu.exec(this.source.slice(this.offset));
        if (!match) this.fail('expected an identifier');
        this.offset += match[0].length;
        return match[0];
    }

    private endStatement(inBlock: boolean) {
        const previous = this.offset;
        if (this.take(';') || this.offset === this.source.length || (inBlock && this.source[this.offset] === '}')) return;
        if (!LINE_BREAK.test(this.source.slice(previous, this.offset))) this.fail('expected a semicolon or line break');
    }

    private take(token: string): boolean {
        this.skipTrivia();
        if (!this.source.startsWith(token, this.offset)) return false;
        this.offset += token.length;
        return true;
    }

    private takeWord(word: string): boolean {
        this.skipTrivia();
        if (!this.source.startsWith(word, this.offset) || /[\w$]/.test(this.source[this.offset + word.length] ?? '')) return false;
        this.offset += word.length;
        return true;
    }

    private require(token: string) {
        if (!this.take(token)) this.fail(`expected ${JSON.stringify(token)}`);
    }

    private skipTrivia() {
        while (this.offset < this.source.length) {
            if (/\s/u.test(this.source[this.offset])) this.offset++;
            else if (this.source.startsWith('//', this.offset)) {
                this.offset += 2;
                while (this.offset < this.source.length && !LINE_BREAK.test(this.source[this.offset])) this.offset++;
            } else if (this.source.startsWith('/*', this.offset)) {
                const end = this.source.indexOf('*/', this.offset + 2);
                if (end < 0) this.fail('unterminated block comment');
                this.offset = end + 2;
            } else break;
        }
    }

    private fail(message: string): never {
        const preceding = this.source.slice(0, this.offset).split(/\r\n|[\r\n\u2028\u2029]/u);
        throw Error(`Workflow script at ${preceding.length}:${(preceding.at(-1)?.length ?? 0) + 1}: ${message}`);
    }
}
