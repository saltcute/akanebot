import { createHash } from "node:crypto";
import { vetLink } from "../links/hygiene.ts";
import { publicJson, type TransportOptions } from "./provider.ts";
import { type LookupSpec, lookupSchema, programInput, programOutput, type Report } from "./research.ts";

const slug = /^[a-z\d][a-z\d_-]{0,38}$/i;
const sensitive = /^(?:constructor|prototype|__proto__|token|secret|api_key|key|password|authorization|email|phone|address|url|html_url)$/i;

export function acceptsInput(spec: LookupSpec, input: string) {
    if (spec.input === "number") return /^\d{1,8}$/.test(input);
    const parts = input.split("/");
    return (
        parts.length === (spec.input === "repository" ? 2 : 1) &&
        parts.every((part) => slug.test(part) && !sensitive.test(part) && !/\d{9}|[a-z\d_-]{24}/i.test(part))
    );
}

function destination(spec: LookupSpec, input: string) {
    if (!acceptsInput(spec, input)) throw new Error("Unsupported lookup input");
    const [base, query, ...extra] = spec.endpoint.split("?");
    if (
        !base ||
        extra.length ||
        !/^https:\/\/[a-z\d.-]+\/(?:[a-zA-Z\d._~-]+\/|\{input\}\/)*(?:[a-zA-Z\d._~-]+|\{input\})?$/.test(base) ||
        spec.endpoint.split("{input}").length !== 2 ||
        (spec.input === "repository" && !base.includes("{input}"))
    )
        throw new Error("Invalid endpoint template");
    if (query !== undefined) {
        const names = new Set<string>();
        for (const field of query.split("&")) {
            const match = /^([a-zA-Z][a-zA-Z\d_-]{0,31})=(?:[a-zA-Z\d_.-]{1,40}|\{input\})$/.exec(field);
            const name = match?.[1]?.toLowerCase();
            if (!name || names.has(name) || sensitive.test(name) || /action|token|secret|auth|key|redirect|callback|url/.test(name))
                throw new Error("Unsafe query");
            names.add(name);
        }
    }
    const raw = spec.endpoint.replace("{input}", input);
    const vetted = vetLink(raw);
    if (!vetted.ok || vetted.looksPrivate || vetted.url.href !== raw) throw new Error("Unsafe destination");
    return vetted.url;
}

// Dot paths are data, never expressions. Only small scalar fields are eligible as evidence.
function values(spec: LookupSpec, data: unknown) {
    return spec.fields.map(({ path, label }) => {
        if (!/^[A-Za-z][A-Za-z0-9 _-]{0,31}$/.test(label)) throw new Error("Invalid label");
        let value = data;
        for (const key of path.split(".")) {
            if (!/^(?:[a-zA-Z][a-zA-Z0-9_-]*|[0-9]{1,3})$/.test(key) || sensitive.test(key)) throw new Error("Invalid field");
            if (typeof value !== "object" || !value || !Object.hasOwn(value, key)) return undefined;
            value = (value as Record<string, unknown>)[key];
        }
        if (typeof value === "number" && Number.isFinite(value)) return String(value);
        if (typeof value === "boolean") return String(value);
        if (typeof value !== "string" || !value.trim() || !/^[\p{L}\p{M}\p{N} _!?,'():+%-]{1,80}$/u.test(value)) return undefined;
        return value;
    });
}

export function checkLookup(report: Report) {
    if (report.decision !== "candidate") return;
    if (report.program) {
        if (
            report.lookup ||
            report.programTest !== "passed" ||
            !programInput.safeParse(report.program.exampleInput).success ||
            !programOutput.safeParse(report.program.exampleOutput).success
        )
            return;
        return { exampleUrl: "", credential: null, ready: true };
    }
    if (!report.lookup) return;
    try {
        const spec = lookupSchema.parse(report.lookup);
        const url = destination(spec, spec.exampleInput);
        if (
            !report.sources.some((source) => {
                const link = vetLink(source);
                return link.ok && !link.looksPrivate && link.url.protocol === "https:";
            })
        )
            return;
        const result = values(spec, JSON.parse(spec.exampleJson));
        if (!spec.fields.every((field, i) => field.expected === result[i])) return;
        const credential =
            spec.auth === "bearer"
                ? `AKANE_LOOKUP_${createHash("sha256").update(JSON.stringify(spec)).digest("hex").slice(0, 20).toUpperCase()}_KEY`
                : null;
        return { exampleUrl: url.href, credential, ready: !credential || !!process.env[credential] };
    } catch {
        return;
    }
}

export type PublicLookup = (report: Report, input: string, signal: AbortSignal, valid: () => boolean) => Promise<string | undefined>;

export function createPublicLookup(options: TransportOptions = {}): PublicLookup {
    return async (report, input, signal, valid) => {
        const check = checkLookup(report);
        const spec = report.lookup;
        if (!check || !spec) throw new Error("Invalid candidate");
        const key = check.credential ? (options.env ?? process.env)[check.credential] : undefined;
        if (check.credential && !key) throw new Error("Missing credential");
        const target = destination(spec, input);
        const data = await publicJson(target, signal, valid, options, key ? { authorization: `Bearer ${key}` } : {});
        const result = values(spec, data);
        if (result.some((value) => value === undefined || (key && value.includes(key)))) return;
        return spec.fields.map(({ label }, index) => `${label} = ${result[index]}`).join(", ");
    };
}
