import { useEffect, useMemo, useRef, useState } from "react";
import { DEFAULT_SETTINGS, parseFoldseek, selectRows, validateSettings } from "../lib/afdb-core.mjs";

type Settings = {
  minProbability: number; minQcov: number; minLength: number; maxHits: number;
  dedupMode: "none" | "exact" | "near"; similarity: number; shorterCoverage: number; lengthRatio: number;
};
type Row = {
  id: string; order?: number; query: string; target: string; accession: string;
  fragment?: string | number; version?: string | number; tstart: number; tend: number;
  qcov: number; probability: number; species?: string; taxid?: string;
  status?: "pending" | "success" | "failed"; error?: string; caCount?: number;
  atomCount?: number; meanPlddt?: number; representativeId?: string; [key: string]: unknown;
};
type Context = { id: string; token: string };
type Stats = { total?: number; pending?: number; success?: number; failed?: number; retained?: number; removed?: number };
type Job = { id: string; filename: string; settings: Settings; total: number; items: Row[]; stats?: Stats; expiresAt?: string; finalized?: boolean; warnings?: unknown[] };
type Stage = "idle" | "creating" | "processing" | "deduplicating" | "ready" | "paused" | "error" | "downloading";
type Decision = { retainedIds: string[]; removed: { id: string; representativeId: string; reason?: string }[]; edgeCount?: number; edges?: unknown[] };
const STORAGE_KEY = "foldcut-current-job-v1";
const FILE_LIMIT = 25 * 1024 * 1024;
const PAGE_SIZE = 12;
const stageLabels: Record<Stage, string> = { idle: "等待上傳", creating: "建立工作", processing: "下載、核對與裁切", deduplicating: "比較片段並去冗餘", ready: "處理完成", paused: "工作已暫停", error: "工作需要處理", downloading: "正在打包下載" };

function Icon({ name, size = 20 }: { name: string; size?: number }) {
  const paths: Record<string, React.ReactNode> = {
    upload: <><path d="M12 16V4m-5 5 5-5 5 5"/><path d="M4 16v4h16v-4"/></>,
    file: <><path d="M14 3H6v18h12V7z"/><path d="M14 3v5h5M9 12h6m-6 4h6"/></>,
    down: <><path d="M12 3v12m-5-5 5 5 5-5"/><path d="M4 16v5h16v-5"/></>,
    check: <path d="m5 12 4 4L19 6"/>,
    info: <><circle cx="12" cy="12" r="9"/><path d="M12 11v6m0-10v1"/></>,
    close: <path d="m6 6 12 12M6 18 18 6"/>,
    search: <><circle cx="10" cy="10" r="6"/><path d="m15 15 5 5"/></>,
    settings: <><path d="M4 7h16M4 17h16"/><circle cx="9" cy="7" r="3"/><circle cx="15" cy="17" r="3"/></>,
  };
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{paths[name] || paths.file}</svg>;
}

function NumericField({ label, hint, value, onChange, step = .01, min = 0, max = 1, disabled = false }: { label: string; hint?: string; value: number; onChange: (value: number) => void; step?: number; min?: number; max?: number; disabled?: boolean }) {
  return <label className="numeric-field"><span>{label}</span><input type="number" value={Number.isFinite(value) ? value : ""} min={min} max={max} step={step} disabled={disabled} onChange={event => onChange(event.target.value === "" ? Number.NaN : Number(event.target.value))}/>{hint && <small>{hint}</small>}</label>;
}

async function api(path: string, context?: Context | null, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  if (context) headers.set("Authorization", `Bearer ${context.token}`);
  if (typeof init.body === "string") headers.set("Content-Type", "application/json");
  const response = await fetch(path, { ...init, headers, cache: "no-store" });
  let result: any;
  try { result = await response.json(); } catch { throw new Error(`伺服器回應無法讀取（${response.status}）。請稍後重試。`); }
  if (!response.ok) throw new Error(typeof result.error === "string" ? result.error : result.error?.message || result.message || `請求失敗（${response.status}）`);
  return result;
}

function readable(value: unknown): string {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return String(object.message || object.reason || object.error || JSON.stringify(value));
  }
  return String(value ?? "");
}

export default function Home() {
  const [text, setText] = useState("");
  const [filename, setFilename] = useState("");
  const [fileSize, setFileSize] = useState(0);
  const [settings, setSettings] = useState<Settings>({ ...DEFAULT_SETTINGS } as Settings);
  const [stage, setStage] = useState<Stage>("idle");
  const [job, setJob] = useState<Job | null>(null);
  const [context, setContext] = useState<Context | null>(null);
  const [savedContext, setSavedContext] = useState<Context | null>(null);
  const [decisions, setDecisions] = useState<Decision | null>(null);
  const [activeIds, setActiveIds] = useState<string[]>([]);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [dragging, setDragging] = useState(false);
  const [loadingFile, setLoadingFile] = useState(false);
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [page, setPage] = useState(1);
  const [dedupProgress, setDedupProgress] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const workerRef = useRef<Worker | null>(null);
  const pausedRef = useRef(false);
  const contextRef = useRef<Context | null>(null);
  const jobRef = useRef<Job | null>(null);
  const busy = ["creating", "processing", "deduplicating", "downloading"].includes(stage);
  const locked = !!job || busy;

  useEffect(() => {
    try {
      const stored = JSON.parse(sessionStorage.getItem(STORAGE_KEY) || "null");
      if (stored?.id && stored?.token) setSavedContext(stored);
    } catch { try { sessionStorage.removeItem(STORAGE_KEY); } catch { /* Storage may be unavailable in a private browsing context. */ } }
    return () => { abortRef.current?.abort(); workerRef.current?.terminate(); };
  }, []);

  useEffect(() => { contextRef.current = context; }, [context]);
  useEffect(() => { jobRef.current = job; }, [job]);
  useEffect(() => { setPage(1); }, [search, statusFilter, text]);

  const parsed = useMemo(() => {
    if (!text) return { data: null, error: "" };
    try { return { data: parseFoldseek(text) as { rows: Row[]; warnings: unknown[]; schema: string }, error: "" }; }
    catch (cause) { return { data: null, error: cause instanceof Error ? cause.message : String(cause) }; }
  }, [text]);

  const selection = useMemo(() => {
    if (!parsed.data) return { data: null, error: "" };
    try { return { data: selectRows(parsed.data.rows, validateSettings(settings)) as { selected: Row[]; rejected: unknown[]; duplicateRows: unknown[]; warnings: unknown[] }, error: "" }; }
    catch (cause) { return { data: null, error: cause instanceof Error ? cause.message : String(cause) }; }
  }, [parsed.data, settings]);

  const removedMap = useMemo(() => new Map((decisions?.removed || job?.items.filter(row => row.decision === "removed").map(row => ({ id: row.id, representativeId: String(row.representativeId || ""), reason: String(row.reason || "") })) || []).map(row => [String(row.id), row])), [decisions, job]);
  const retainedSet = useMemo(() => new Set((decisions?.retainedIds || job?.items.filter(row => row.decision === "retained").map(row => row.id) || []).map(String)), [decisions, job]);
  const rows = job?.items || selection.data?.selected || [];
  const stats = {
    total: job?.total ?? selection.data?.selected.length ?? 0,
    success: job?.items.filter(item => item.status === "success").length ?? 0,
    failed: job?.items.filter(item => item.status === "failed").length ?? 0,
    pending: job?.items.filter(item => !item.status || item.status === "pending").length ?? 0,
    retained: decisions?.retainedIds.length ?? job?.stats?.retained ?? 0,
    removed: decisions?.removed.length ?? job?.stats?.removed ?? 0,
  };
  const processed = stats.success + stats.failed;
  const progress = stage === "ready" || stage === "downloading" ? 100 : stats.total ? Math.round(processed / stats.total * 100) : 0;
  const filteredRows = rows.filter(row => {
    const id = String(row.id);
    const query = `${row.accession} ${row.species || ""} ${row.query} ${row.target}`.toLowerCase();
    if (search && !query.includes(search.toLowerCase())) return false;
    if (statusFilter === "retained") return retainedSet.has(id) || row.decision === "retained";
    if (statusFilter === "removed") return removedMap.has(id) || row.decision === "removed";
    if (statusFilter !== "all") return row.status === statusFilter;
    return true;
  });
  const pageCount = Math.max(1, Math.ceil(filteredRows.length / PAGE_SIZE));
  const visiblePage = Math.min(page, pageCount);
  const visibleRows = filteredRows.slice((visiblePage - 1) * PAGE_SIZE, visiblePage * PAGE_SIZE);

  function updateSetting(key: keyof Settings, value: number | string) {
    setSettings(current => ({ ...current, [key]: value } as Settings));
    setError("");
  }

  async function loadFile(file: File) {
    if (locked) return;
    setError(""); setNotice("");
    if (!/\.(m8|tsv|txt)$/i.test(file.name)) { setError("請選擇 .m8、.tsv 或 .txt 的 Foldseek 結果檔。"); return; }
    if (file.size > FILE_LIMIT) { setError("檔案超過 25 MiB，請先縮減匯出結果。"); return; }
    setLoadingFile(true);
    try {
      const content = await file.text();
      if (content.includes("\0")) throw new Error("無法讀取二進位檔案，請上傳 tab 分隔的文字結果。");
      setText(content); setFilename(file.name); setFileSize(file.size);
    } catch (cause) { setError(cause instanceof Error ? cause.message : "讀取檔案失敗。"); }
    finally { setLoadingFile(false); }
  }

  async function loadExample() {
    if (locked) return;
    setLoadingFile(true); setError(""); setNotice("");
    try {
      const response = await fetch("/api/example", { cache: "no-store" });
      if (!response.ok) throw new Error("範例暫時無法載入，請直接上傳您的 Foldseek 結果。");
      let content: string; let name = "foldcut-example-afdb.tsv";
      if ((response.headers.get("content-type") || "").includes("application/json")) {
        const data: any = await response.json(); content = data.text; name = data.filename || name;
      } else content = await response.text();
      setText(content); setFilename(name); setFileSize(new Blob([content]).size);
      setNotice("已載入 AFDB 示範輸入；查詢名稱與分數為示範設定。按「開始處理」後才會下載公開模型。");
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setLoadingFile(false); }
  }

  function remember(next: Context) {
    contextRef.current = next; setContext(next); setSavedContext(null);
    try { sessionStorage.setItem(STORAGE_KEY, JSON.stringify(next)); } catch { /* Active tab can still process. */ }
  }

  function updateItem(item: Row) {
    setJob(current => {
      if (!current) return current;
      const updated = { ...current, items: current.items.map(row => String(row.id) === String(item.id) ? { ...row, ...item } : row) };
      jobRef.current = updated;
      return updated;
    });
  }

  async function fetchJob(current: Context, signal?: AbortSignal) {
    const data = await api(`/api/jobs/${encodeURIComponent(current.id)}`, current, { signal });
    const next = { ...data, items: data.items || data.rows || [] } as Job;
    jobRef.current = next; setJob(next); setSettings(next.settings);
    return next;
  }

  function pause() {
    pausedRef.current = true;
    abortRef.current?.abort(); workerRef.current?.terminate();
    setActiveIds([]); setStage("paused");
    setNotice("工作已暫停。已完成的項目會保留，您可接續處理。");
  }

  async function runDedup(items: Row[], selectedSettings: Settings, signal: AbortSignal): Promise<Decision> {
    if (signal.aborted) throw new DOMException("Aborted", "AbortError");
    return new Promise((resolve, reject) => {
      const worker = new Worker("/dedup-worker.mjs", { type: "module" });
      workerRef.current = worker;
      const abort = () => { worker.terminate(); reject(new DOMException("Aborted", "AbortError")); };
      signal.addEventListener("abort", abort, { once: true });
      const clean = () => { signal.removeEventListener("abort", abort); worker.terminate(); workerRef.current = null; };
      worker.onmessage = event => {
        if (event.data.type === "progress") {
          const p = event.data.progress;
          const value = typeof p === "number" ? p : p?.fraction ?? (p?.total ? (p.current ?? p.processed ?? p.completed ?? 0) / p.total : 0);
          setDedupProgress(Math.min(100, Math.max(0, Math.round(value <= 1 ? value * 100 : value))));
        } else if (event.data.type === "result") { clean(); resolve(event.data.result); }
        else if (event.data.type === "error") { clean(); reject(new Error(event.data.error || "去冗餘分析失敗。")); }
      };
      worker.onerror = () => { clean(); reject(new Error("去冗餘工作無法執行，請接續工作重試。")); };
      worker.postMessage({ items, settings: selectedSettings });
    });
  }

  async function processJob(current: Context, initial?: Job, retryFailed = false) {
    pausedRef.current = false;
    const controller = new AbortController(); abortRef.current = controller;
    setError(""); setNotice(""); setStage("processing"); setDecisions(null);
    try {
      let latest = initial || await fetchJob(current, controller.signal);
      if (latest.finalized && !retryFailed) { setStage("ready"); return; }
      const queue = latest.items.filter(row => !row.status || row.status === "pending" || retryFailed && row.status === "failed");
      let cursor = 0;
      const doOne = async () => {
        while (cursor < queue.length && !controller.signal.aborted) {
          const row = queue[cursor++]; const id = String(row.id);
          setActiveIds(active => [...active, id]);
          try {
            const response = await api(`/api/jobs/${encodeURIComponent(current.id)}/items/${encodeURIComponent(id)}`, current, { method: "POST", signal: controller.signal });
            updateItem(response.item || response);
          } catch (cause) {
            if (!controller.signal.aborted) updateItem({ ...row, status: "failed", error: cause instanceof Error ? cause.message : String(cause) });
          } finally { setActiveIds(active => active.filter(value => value !== id)); }
        }
      };
      await Promise.all(Array.from({ length: Math.min(3, queue.length) }, doOne));
      if (controller.signal.aborted) return;
      latest = await fetchJob(current, controller.signal);
      if (latest.items.some(row => !row.status || row.status === "pending")) {
        setStage("paused"); setNotice("部分項目尚未完成，請接續處理。已完成的模型不會重複下載。"); return;
      }
      const results = await api(`/api/jobs/${encodeURIComponent(current.id)}/results`, current, { signal: controller.signal });
      if (!results.items?.length) {
        setStage("error"); setError("本次沒有成功取得的模型。請查看逐筆原因，確認來源版本後重試失敗項目。"); return;
      }
      setStage("deduplicating"); setDedupProgress(0);
      const decision = await runDedup(results.items, latest.settings, controller.signal);
      if (controller.signal.aborted) return;
      setDecisions(decision);
      const finalized = await api(`/api/jobs/${encodeURIComponent(current.id)}/finalize`, current, {
        method: "POST", signal: controller.signal,
        body: JSON.stringify({ retainedIds: decision.retainedIds, removed: decision.removed, edgeCount: decision.edgeCount ?? decision.edges?.length ?? 0 }),
      });
      setJob(existing => existing ? { ...existing, stats: finalized.stats || existing.stats, finalized: true } : existing);
      setStage("ready"); setNotice("");
    } catch (cause) {
      if (controller.signal.aborted || pausedRef.current) { setStage("paused"); return; }
      setStage("error"); setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      setActiveIds([]);
    }
  }

  async function start() {
    if (!selection.data?.selected.length || selection.error || parsed.error || busy) return;
    setStage("creating"); setError(""); setNotice("");
    try {
      const result = await api("/api/jobs", null, { method: "POST", body: JSON.stringify({ text, filename, settings: validateSettings(settings) }) });
      const current = { id: result.id, token: result.token }; remember(current);
      const next: Job = { ...result, items: result.items || result.rows || [] };
      setJob(next); jobRef.current = next;
      await processJob(current, next);
    } catch (cause) { setStage("error"); setError(cause instanceof Error ? cause.message : String(cause)); }
  }

  async function resume() {
    const current = context || savedContext;
    if (!current) return;
    remember(current); await processJob(current);
  }

  async function download() {
    if (!context || busy) return;
    setStage("downloading"); setError("");
    try {
      const response = await fetch(`/api/jobs/${encodeURIComponent(context.id)}/download.zip`, { headers: { Authorization: `Bearer ${context.token}` } });
      if (!response.ok) {
        const data: any = await response.json().catch(() => ({}));
        throw new Error(data.error?.message || data.error || data.message || "ZIP 下載失敗，請稍後重試。");
      }
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a"); anchor.href = url;
      anchor.download = `FoldCut_AFDB_${new Date().toISOString().slice(0, 10)}_${context.id.slice(0, 8)}.zip`;
      document.body.appendChild(anchor); anchor.click(); anchor.remove(); setTimeout(() => URL.revokeObjectURL(url), 60000);
      setStage("ready"); setNotice("ZIP 已準備完成，請查看瀏覽器的下載項目。");
    } catch (cause) { setStage("ready"); setError(cause instanceof Error ? cause.message : String(cause)); }
  }

  async function clearJob() {
    const current = context || savedContext;
    if (busy) return;
    setError("");
    try {
      if (current) await api(`/api/jobs/${encodeURIComponent(current.id)}`, current, { method: "DELETE" });
      try { sessionStorage.removeItem(STORAGE_KEY); } catch { /* Clearing the server job does not require browser storage. */ }
      setSavedContext(null); setContext(null); contextRef.current = null;
      setJob(null); jobRef.current = null; setDecisions(null); setStage("idle"); setNotice("工作與暫存結果已清除，可調整門檻開始新工作。");
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  }

  const warnings = [...(parsed.data?.warnings || []), ...(selection.data?.warnings || [])];
  const errorMessage = error || parsed.error || selection.error;
  const exclusionReasons = useMemo(() => {
    const counts = new Map<string, number>();
    for (const row of selection.data?.rejected || []) {
      const reason = readable((row as Record<string, unknown>).reason || row);
      counts.set(reason, (counts.get(reason) || 0) + 1);
    }
    return [...counts.entries()];
  }, [selection.data]);
  const hasResult = stage === "ready" || stage === "downloading";

  return <>
    <header className="site-header"><div className="header-inner">
      <a className="brand" href="#" aria-label="FoldCut 首頁"><span className="brand-mark"><i/><i/><i/></span><strong>FoldCut</strong><span className="brand-divider"/><span className="brand-subtitle">AFDB 結構裁切</span></a>
      <a className="header-help" href="#how-it-works">使用說明 <Icon name="info" size={17}/></a>
    </div></header>
    <main className="workspace">
      <section className="intro"><div><span className="eyebrow">從搜尋結果，到結構資料集</span><h1>把 Foldseek 結果，整理成一組 PDB。</h1><p>上傳 AFDB 搜尋結果，自動下載、核對、裁切與去冗餘。所有設定與處理紀錄，一起收進 ZIP。</p></div><span className="format-tag">Foldseek × AlphaFold DB</span></section>
      <div className="workflow" aria-label="處理流程"><span className={text ? "workflow-step complete" : "workflow-step active"}>上傳結果</span><span className={stage === "processing" ? "workflow-step active" : hasResult || stage === "deduplicating" ? "workflow-step complete" : "workflow-step"}>下載與裁切</span><span className={stage === "deduplicating" ? "workflow-step active" : hasResult ? "workflow-step complete" : "workflow-step"}>去冗餘</span><span className={hasResult ? "workflow-step active" : "workflow-step"}>下載 ZIP</span></div>

      {(savedContext || context) && !job && <div className="resume-banner"><div><strong>找到上一個工作</strong><span>可接續未完成的處理，或重新下載結果。</span></div><button className="button secondary" onClick={resume} disabled={busy}>接續上次工作</button><button className="text-button" onClick={clearJob} disabled={busy}>清除</button></div>}
      {errorMessage && <div className="message error-message" role="alert"><Icon name="info"/><span>{errorMessage}</span></div>}
      {notice && <div className="message notice-message" role="status"><Icon name="info"/><span>{notice}</span></div>}

      <section className="setup-grid" aria-label="輸入與篩選設定">
        <div className="panel upload-panel"><div className="panel-heading"><h2>Foldseek 結果檔</h2><span className="label-tag">AFDB</span></div>
          <div className={`dropzone${dragging ? " dragging" : ""}${text ? " has-file" : ""}${locked ? " locked" : ""}`} onDragOver={event => { event.preventDefault(); if (!locked) setDragging(true); }} onDragLeave={() => setDragging(false)} onDrop={event => { event.preventDefault(); setDragging(false); if (event.dataTransfer.files[0]) void loadFile(event.dataTransfer.files[0]); }}>
            <input ref={inputRef} type="file" accept=".m8,.tsv,.txt" disabled={locked} className="file-input" id="foldseek-file" onChange={event => { if (event.target.files?.[0]) void loadFile(event.target.files[0]); event.target.value = ""; }}/>
            <div className="upload-icon"><Icon name={text ? "file" : "upload"} size={29}/></div>
            {text ? <><strong className="filename" title={filename}>{filename}</strong><p>{(fileSize / 1024 / 1024).toFixed(2)} MiB{parsed.data ? ` · ${parsed.data.rows.length.toLocaleString()} 筆 AFDB 結果` : ""}</p><button className="button secondary small" onClick={() => inputRef.current?.click()} disabled={locked || loadingFile}>更換檔案</button></> : <><strong>將結果檔拖曳到這裡</strong><p>或從電腦選擇 Foldseek 匯出檔</p><button className="button secondary" onClick={() => inputRef.current?.click()} disabled={locked || loadingFile}>{loadingFile ? "讀取中…" : "選擇檔案"}</button></>}
            <span className="file-support">.m8、.tsv、.txt · 最大 25 MiB</span>
          </div>
          <div className="upload-bottom"><span>使用含完整目標序列與對齊區間的匯出結果。</span><button className="text-button" onClick={loadExample} disabled={locked || loadingFile}>{loadingFile ? "載入中…" : "載入範例"}</button></div>
        </div>
        <div className="panel settings-panel"><div className="panel-heading"><h2>篩選門檻</h2><Icon name="settings" size={19}/></div><p className="panel-description">以查詢端覆蓋率篩選，再依目標對齊區間裁切。</p>
          <div className="settings-fields"><NumericField label="Probability" hint="0–1，數值越高越嚴格" value={settings.minProbability} onChange={value => updateSetting("minProbability", value)} disabled={locked}/><NumericField label="Query coverage" hint="0.70 表示涵蓋查詢結構的 70%" value={settings.minQcov} onChange={value => updateSetting("minQcov", value)} disabled={locked}/><NumericField label="最短裁切長度" hint="殘基數，包含兩端點" value={settings.minLength} min={1} max={10000} step={1} onChange={value => updateSetting("minLength", value)} disabled={locked}/><NumericField label="單次最多模型數" hint="最多 1,000 筆，不會自動截斷" value={settings.maxHits} min={1} max={1000} step={1} onChange={value => updateSetting("maxHits", value)} disabled={locked}/></div>
          <details className="advanced"><summary>去冗餘與進階設定 <span className="custom-chevron"/></summary><div className="advanced-content"><label className="select-field"><span>去冗餘方式</span><div className="select-wrap"><select value={settings.dedupMode} onChange={event => updateSetting("dedupMode", event.target.value)} disabled={locked}><option value="near">同物種近似去冗餘</option><option value="exact">同物種完全相同片段</option><option value="none">保留所有通過篩選的片段</option></select><span className="custom-chevron"/></div></label><p className="setting-note">各查詢獨立處理。相同目標與裁切區間的重複輸入會先合併。</p>{settings.dedupMode === "near" && <><div className="near-fields"><NumericField label="匹配區塊相似度" value={settings.similarity} onChange={value => updateSetting("similarity", value)} disabled={locked}/><NumericField label="較短序列覆蓋率" value={settings.shorterCoverage} onChange={value => updateSetting("shorterCoverage", value)} disabled={locked}/><NumericField label="長度比" value={settings.lengthRatio} onChange={value => updateSetting("lengthRatio", value)} disabled={locked}/></div><p className="setting-note">相似度達門檻，或較短序列覆蓋率與長度比同時達門檻，即視為近似片段。採 matching-block 指標。</p></>}</div></details>
        </div>
      </section>

      <section className="action-bar" aria-label="開始工作"><div className="selection-summary">{parsed.data ? <><strong>{selection.data?.selected.length.toLocaleString() ?? "—"}</strong><span>筆待處理{selection.data ? ` · ${selection.data.rejected.length.toLocaleString()} 筆未通過門檻 · ${selection.data.duplicateRows.length.toLocaleString()} 筆重複輸入` : ""}</span></> : <><strong>準備好您的結果檔</strong><span>模型會逐一核對目標序列，再保留對齊區間的全部原子。</span></>}</div><div className="action-buttons">{job ? busy && stage !== "downloading" ? <button className="button secondary" onClick={pause}>暫停處理</button> : <><button className="text-button" onClick={clearJob} disabled={busy}>清除工作</button>{!hasResult && <button className="button primary" onClick={resume} disabled={busy}>接續處理</button>}</> : <button className="button primary" onClick={start} disabled={!selection.data?.selected.length || !!errorMessage || busy || loadingFile}>{stage === "creating" ? "建立工作中…" : "開始處理"}<Icon name="check" size={19}/></button>}</div></section>

      {job && <section className={`panel progress-panel${hasResult ? " ready-panel" : ""}`} aria-label="工作進度"><div className="progress-heading"><div><span className="eyebrow">您的 AFDB 資料集</span><h2 aria-live="polite">{stageLabels[stage]}</h2></div>{hasResult ? <button className="button primary download-button" onClick={download} disabled={busy}><Icon name="down"/>{stage === "downloading" ? "打包中，請稍候…" : "下載 PDB ZIP"}</button> : <span className="progress-percent">{stage === "deduplicating" ? `${dedupProgress}%` : `${progress}%`}</span>}</div><div className="progress-track" role="progressbar" aria-label="模型處理進度" aria-valuemin={0} aria-valuemax={100} aria-valuenow={stage === "deduplicating" ? dedupProgress : progress}><span style={{ width: `${stage === "deduplicating" ? dedupProgress : progress}%` }}/></div><div className="stats-grid"><div><span>總模型數</span><strong>{stats.total.toLocaleString()}</strong></div><div><span>下載並裁切成功</span><strong>{stats.success.toLocaleString()}</strong></div><div><span>保留片段</span><strong>{hasResult ? stats.retained.toLocaleString() : "—"}</strong></div><div><span>去冗餘移除</span><strong>{hasResult ? stats.removed.toLocaleString() : "—"}</strong></div><div className={stats.failed ? "failure-stat" : ""}><span>無法處理</span><strong>{stats.failed.toLocaleString()}</strong></div></div><div className="progress-footnote"><p>{hasResult ? "ZIP 包含 PDB、裁切清單、去冗餘對應、跳過原因與完整參數。" : "處理期間請保持頁面開啟。您可暫停，或重新整理後接續同一工作。"}{job.expiresAt && <span> 存取期限：{new Date(job.expiresAt).toLocaleString("zh-TW", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false })}。</span>}</p>{stats.failed > 0 && !busy && <button className="text-button" onClick={() => context && void processJob(context, undefined, true)}>重試失敗項目</button>}</div></section>}

      {!!rows.length && <section className="panel results-panel" aria-label="模型清單"><div className="results-heading"><div><h2>{job ? "處理明細" : "篩選結果預覽"}</h2><p>{job ? "逐筆檢查來源、裁切範圍與處理結果。" : "預覽通過門檻的 AFDB 模型，尚未開始下載。"}</p></div><label className="search-field"><Icon name="search" size={18}/><input type="search" placeholder="搜尋 ID、物種或查詢名稱" aria-label="搜尋模型清單" value={search} onChange={event => setSearch(event.target.value)}/></label></div>{job && <div className="table-filters" role="group" aria-label="依狀態篩選">{[["all", "全部"], ["success", "已裁切"], ["failed", "無法處理"], ["pending", "待處理"], ...(decisions || job.finalized ? [["retained", "保留"], ["removed", "去冗餘移除"]] : [])].map(([value, label]) => <button key={value} className={statusFilter === value ? "filter-button selected" : "filter-button"} onClick={() => setStatusFilter(value)}>{label}</button>)}</div>}<div className="table-scroll"><table><thead><tr><th>AFDB 模型</th><th>物種</th><th>查詢</th><th>裁切區間</th><th>Query coverage</th><th>狀態</th></tr></thead><tbody>{visibleRows.map(row => {
          const id = String(row.id); const removed = removedMap.get(id); const active = activeIds.includes(id); const retained = retainedSet.has(id) || row.decision === "retained";
          const label = active ? "處理中" : removed || row.decision === "removed" ? "去冗餘移除" : retained ? "保留" : row.status === "success" ? "已裁切" : row.status === "failed" ? "無法處理" : job ? "待處理" : "通過篩選";
          return <tr key={id}><td><strong className="model-id">{row.accession}</strong><small>{row.fragment ? `F${row.fragment}` : ""}{row.version ? ` · v${row.version}` : ""}</small></td><td><span className="species-name" title={row.species || "未提供物種"}>{row.species || "未提供物種"}</span></td><td><span className="query-name" title={row.query}>{row.query}</span></td><td className="monospace">{row.tstart}–{row.tend}<small>{row.caCount || Math.abs(row.tend - row.tstart) + 1} 個殘基</small></td><td>{(row.qcov * 100).toFixed(1)}%<small>prob {row.probability.toFixed(3)}</small></td><td><span className={`status-badge ${active ? "working" : removed || row.decision === "removed" ? "removed" : row.status === "failed" ? "failed" : row.status === "success" || !job ? "success" : "pending"}`}>{active && <span className="spinner"/>}{label}</span>{row.error && <small className="row-error">{row.error}</small>}{removed && <small className="representative-note">代表：{rows.find(item => String(item.id) === String(removed.representativeId))?.accession || removed.representativeId}</small>}</td></tr>;
        })}{!visibleRows.length && <tr><td colSpan={6} className="empty-table">沒有符合此條件的模型。</td></tr>}</tbody></table></div><div className="pagination"><span>{filteredRows.length ? `${(visiblePage - 1) * PAGE_SIZE + 1}–${Math.min(visiblePage * PAGE_SIZE, filteredRows.length)}` : "0"} / {filteredRows.length.toLocaleString()} 筆</span><div><button className="button secondary small" disabled={visiblePage <= 1} onClick={() => setPage(visiblePage - 1)}>上一頁</button><span>{visiblePage} / {pageCount}</span><button className="button secondary small" disabled={visiblePage >= pageCount} onClick={() => setPage(visiblePage + 1)}>下一頁</button></div></div></section>}

      {!job && selection.data && (selection.data.rejected.length > 0 || selection.data.duplicateRows.length > 0) && <details className="warnings-panel"><summary>排除與合併原因</summary><ul>{exclusionReasons.map(([reason, count]) => <li key={reason}>{reason}：{count.toLocaleString()} 筆</li>)}{selection.data.duplicateRows.length > 0 && <li>相同查詢、模型版本與裁切範圍，合併 {selection.data.duplicateRows.length.toLocaleString()} 筆重複結果。</li>}</ul></details>}
      {warnings.length > 0 && !job && <details className="warnings-panel"><summary>輸入提醒（{warnings.length}）</summary><ul>{warnings.slice(0, 20).map((warning, index) => <li key={index}>{readable(warning)}</li>)}</ul>{warnings.length > 20 && <p>其餘提醒已省略，完整紀錄會隨工作保存。</p>}</details>}
      <section className="how-section" id="how-it-works"><div><h2>為您的分析保留可追溯紀錄。</h2><p>每份資料集都記錄模型版本、裁切區間、來源與結果 SHA256，讓後續分析與方法撰寫有據可循。</p></div><div className="help-list"><details><summary>我應該上傳哪一種檔案？<span className="custom-chevron"/></summary><p>支援 Foldseek 網站完整的 21 欄 AFDB 結果檔，或帶表頭的 TSV。資料需包含 AFDB 目標 ID 與模型版本、查詢／目標對齊範圍、query length、probability，以及完整目標序列。系統會先檢查格式，再顯示可處理筆數。附帶的 AFDB 示範輸入使用公開目標序列及示範查詢名稱、範圍與分數，不是原研究的搜尋結果。</p><a href="/foldcut-example-afdb.tsv" download="foldcut-example-afdb.tsv">下載範例結果檔</a></details><details><summary>程式如何決定裁切邊界？<span className="custom-chevron"/></summary><p>依 Foldseek 的 tstart–tend，以 1 起始、包含兩端點的 Cα 順序索引擷取，保留所選殘基的全部 ATOM 記錄及原始座標、編號。下載模型的序列必須與結果檔相符；版本或序列不符時會列出原因，不會猜測裁切。這是對齊區間擷取，並非自動判定生物學結構域。</p></details><details><summary>同物種去冗餘如何選代表？<span className="custom-chevron"/></summary><p>每個查詢分別比較同物種片段。依網站 query coverage、probability、片段長度、平均 pLDDT 與登錄號選代表。近似去重使用 matching-block similarity，並非標準序列比對的 identity；完整設定會寫入 ZIP。</p></details><details><summary>工作會保存多久？<span className="custom-chevron"/></summary><p>工作結果的存取有效期為建立後 24 小時。可在此頁接續工作或清除暫存；逾期即無法存取。此有效期不代表伺服器已自動刪除檔案，若要立即移除請使用「清除工作」。</p></details></div></section>
      <footer className="site-footer"><span><strong>FoldCut</strong> · AFDB 結構資料集工具</span><a href="https://github.com/steineggerlab/foldseek" target="_blank" rel="noreferrer">Foldseek</a><a href="https://alphafold.ebi.ac.uk/" target="_blank" rel="noreferrer">AlphaFold DB</a><span className="footer-note">保留原始結構，讓每一步都可追溯。</span></footer>
    </main>
  </>;
}
