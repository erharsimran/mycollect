import { useEffect, useState } from "react";
import { minorToDecimal, toMinorUnits } from "../engine";

/** undefined = empty box, null = text that isn't a number yet (keep what the user is typing). */
type Parse = (text: string) => number | undefined | null;

interface NumInputProps {
  label: string;
  value: number | undefined;
  format: (n: number) => string;
  parse: Parse;
  onChange: (n: number | undefined) => void;
  details?: string;
  prefix?: string;
  suffix?: string;
  min?: number;
  max?: number;
}

/** Keeps the raw text locally so "12." or "1." can be typed, and only reports valid numbers up. */
function NumInput(p: NumInputProps) {
  const show = (v: number | undefined) => (v === undefined ? "" : p.format(v));
  const [text, setText] = useState(show(p.value));
  useEffect(() => {
    const cur = p.parse(text);
    if (cur !== null && cur !== p.value) setText(show(p.value));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.value]);

  return (
    <s-number-field
      label={p.label}
      value={text}
      details={p.details}
      prefix={p.prefix}
      suffix={p.suffix}
      min={p.min}
      max={p.max}
      onInput={(e) => {
        const t = e.currentTarget.value;
        setText(t);
        const parsed = p.parse(t);
        if (parsed !== null) p.onChange(parsed);
      }}
    />
  );
}

const parseInt0: Parse = (t) => {
  const s = t.trim();
  if (s === "") return undefined;
  return /^-?\d+$/.test(s) ? Number(s) : null;
};

export function IntInput(p: { label: string; value: number | undefined; onChange: (n: number | undefined) => void; details?: string; min?: number; max?: number; suffix?: string }) {
  return <NumInput {...p} format={String} parse={parseInt0} />;
}

export function MoneyInput(p: {
  label: string;
  minor: number | undefined;
  decimals: number;
  symbol: string;
  onChange: (minor: number | undefined) => void;
  details?: string;
}) {
  return (
    <NumInput
      label={p.label}
      value={p.minor}
      details={p.details}
      prefix={p.symbol}
      min={0}
      format={(n) => minorToDecimal(n, p.decimals)}
      parse={(t) => {
        const s = t.trim();
        if (s === "") return undefined;
        if (!/^\d+(\.\d*)?$/.test(s)) return null;
        return toMinorUnits(s.endsWith(".") ? s.slice(0, -1) : s, p.decimals);
      }}
      onChange={p.onChange}
    />
  );
}

/** Multiplier stored in basis points (20000 = 2x), edited as "2". */
export function MultiplierInput(p: { label: string; bp: number; onChange: (bp: number) => void; details?: string }) {
  return (
    <NumInput
      label={p.label}
      value={p.bp}
      details={p.details}
      suffix="x"
      min={0}
      format={(n) => String(n / 10000)}
      parse={(t) => {
        const s = t.trim();
        if (s === "") return undefined;
        if (!/^\d+(\.\d*)?$/.test(s)) return null;
        return Math.round(parseFloat(s) * 10000);
      }}
      onChange={(n) => p.onChange(n && n > 0 ? n : 10000)}
    />
  );
}

/** Whole percent edited, stored as basis points (50% = 5000). */
export function PercentInput(p: { label: string; bp: number; onChange: (bp: number) => void; details?: string }) {
  return (
    <NumInput
      label={p.label}
      value={p.bp}
      details={p.details}
      suffix="%"
      min={1}
      max={100}
      format={(n) => String(n / 100)}
      parse={(t) => {
        const s = t.trim();
        if (s === "") return undefined;
        if (!/^\d+(\.\d*)?$/.test(s)) return null;
        return Math.round(parseFloat(s) * 100);
      }}
      onChange={(n) => p.onChange(Math.min(10000, Math.max(1, n ?? 10000)))}
    />
  );
}

/** Comma-separated list stored as string[] (tags, vendors). */
export function CsvInput(p: { label: string; values: string[] | undefined; onChange: (v: string[] | undefined) => void; details?: string }) {
  const join = (v: string[] | undefined) => (v ?? []).join(", ");
  const split = (t: string) => {
    const a = t.split(",").map((x) => x.trim()).filter(Boolean);
    return a.length ? a : undefined;
  };
  const [text, setText] = useState(join(p.values));
  useEffect(() => {
    if (join(split(text)) !== join(p.values)) setText(join(p.values));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.values]);
  return (
    <s-text-field
      label={p.label}
      value={text}
      details={p.details}
      onInput={(e) => {
        setText(e.currentTarget.value);
        p.onChange(split(e.currentTarget.value));
      }}
    />
  );
}

export function Hint({ children }: { children: React.ReactNode }) {
  return <s-text color="subdued">{children}</s-text>;
}
