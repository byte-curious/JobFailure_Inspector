import React, { useState, useEffect } from "react";
import { Search, RefreshCw, AlertCircle, Copy, Send, CheckCircle2 } from "lucide-react";
import { fetchJobs, sendSampleFailure } from "../../api/client";
import type { JobSummary } from "../../api/types";
import { BulkActionBar } from "./BulkActionBar";
import { useToast } from "../Toast";

type IssuesFeedProps = {
    onSelectJob: (jobId: string) => void;
    activeProject?: { id: string; name: string; apiKey?: string } | null;
    authReady?: boolean;
};

export const IssuesFeed: React.FC<IssuesFeedProps> = ({
    onSelectJob,
    activeProject,
    authReady = true,
}) => {
    const [jobs, setJobs] = useState<JobSummary[]>([]);
    const [totalCount, setTotalCount] = useState(0);
    const [availableQueues, setAvailableQueues] = useState<string[]>([]);
    const [loading, setLoading] = useState(true);
    const [sendingSample, setSendingSample] = useState(false);

    // Filters state
    const [selectedQueue, setSelectedQueue] = useState<string>("all");
    const [selectedStatus, setSelectedStatus] = useState<string>("all");
    const [searchQuery, setSearchQuery] = useState("");

    // Checkbox selection state
    const [selectedJobIds, setSelectedJobIds] = useState<Set<string>>(new Set());

    const { showToast } = useToast();

    const loadData = async () => {
        if (!authReady) return;
        setLoading(true);
        try {
            const res = await fetchJobs({
                queue: selectedQueue !== "all" ? selectedQueue : undefined,
                status: selectedStatus !== "all" ? selectedStatus : undefined,
                limit: 25,
            });
            setJobs(res.data);
            setTotalCount(res.pagination.totalCount);
            setAvailableQueues(res.availableQueues);
        } catch (err) {
            console.error("Failed to load jobs feed:", err);
        } finally {
            setLoading(false);
        }
    };

    // Reset filters and selection when switching workspace/project
    useEffect(() => {
        setJobs([]);
        setTotalCount(0);
        setSelectedQueue("all");
        setSelectedStatus("all");
        setSearchQuery("");
        setSelectedJobIds(new Set());
    }, [activeProject?.id]);

    // Re-fetch automatically whenever activeProject or authReady changes
    useEffect(() => {
        if (!authReady) return;
        loadData();
    }, [selectedQueue, selectedStatus, activeProject?.id, authReady]);

    const handleSendSample = async () => {
        setSendingSample(true);
        try {
            await sendSampleFailure(activeProject?.apiKey);
            showToast("✔ Sample failure ingested! Refreshing stream...");
            await loadData();
        } catch (err) {
            showToast((err as Error).message || "Failed to send sample failure");
        } finally {
            setSendingSample(false);
        }
    };

    const copyText = (value: string, label: string) => {
        navigator.clipboard.writeText(value);
        showToast(`${label} copied to clipboard`);
    };

    // Checkbox handlers with strict stopPropagation
    const handleToggleSelect = (id: string, e: React.MouseEvent) => {
        e.stopPropagation();
        setSelectedJobIds((prev) => {
            const next = new Set(prev);
            if (next.has(id)) next.delete(id);
            else next.add(id);
            return next;
        });
    };

    const handleToggleSelectAll = (e: React.ChangeEvent<HTMLInputElement>) => {
        e.stopPropagation();
        if (selectedJobIds.size === filteredJobs.length) {
            setSelectedJobIds(new Set());
        } else {
            setSelectedJobIds(new Set(filteredJobs.map((j) => j.id)));
        }
    };

    // Client-side search filtering
    const filteredJobs = jobs.filter((job) => {
        const q = searchQuery.toLowerCase();
        const errorMsg = job.latestAttempt?.errorMessage?.toLowerCase() || "";
        const errorName = job.latestAttempt?.errorName?.toLowerCase() || "";
        const externalId = job.externalJobId.toLowerCase();
        const queue = job.queueName.toLowerCase();
        return (
            errorMsg.includes(q) ||
            errorName.includes(q) ||
            externalId.includes(q) ||
            queue.includes(q)
        );
    });

    const hasActiveFilters =
        selectedQueue !== "all" || selectedStatus !== "all" || searchQuery.trim().length > 0;

    const apiKey = activeProject?.apiKey || "insp_live_local_development_key";
    const wrapSnippet = `import { Worker } from "bullmq";
import { wrapJob } from "@morpheus.live/sdk";

const worker = new Worker("invoices", wrapJob(async (job) => {
  await fetch("https://api.stripe.com/v1/charges");
}, {
  ingestionUrl: "${window.location.origin}/v1/events/failure",
  apiKey: "${apiKey}"
}));`;

    return (
        <div className="space-y-4">
            {/* Feed Header with Balanced Typography */}
            <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 border-b pb-4" style={{ borderColor: "var(--border)" }}>
                <div>
                    <h1 className="text-2xl font-bold tracking-tight font-sans" style={{ color: "var(--text)" }}>
                        Issues <span className="font-editorial text-3xl font-normal ml-0.5" style={{ color: "var(--accent)" }}>Stream</span>
                    </h1>
                    <p className="text-xs font-mono mt-0.5" style={{ color: "var(--text-muted)" }}>
                        Real-time background worker failures and dead-letter queues
                    </p>
                    <div className="text-[11px] font-mono mt-1" style={{ color: "var(--text-faint)" }}>
                        {loading || !authReady
                            ? "Loading issues..."
                            : totalCount > 0
                            ? `Showing ${jobs.length} of ${totalCount} issues`
                            : "0 issues recorded"}
                    </div>
                </div>

                {/* Filter Controls */}
                <div className="flex flex-wrap items-center gap-2">
                    <div className="relative">
                        <Search className="w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2" style={{ color: "var(--text-faint)" }} />
                        <input
                            type="text"
                            placeholder="Filter by error, ID, queue..."
                            value={searchQuery}
                            onChange={(e) => setSearchQuery(e.target.value)}
                            className="text-xs font-mono pl-8 pr-3 py-1.5 rounded-lg border focus:outline-none w-56 md:w-64"
                            style={{
                                backgroundColor: "var(--surface)",
                                borderColor: "var(--border)",
                                color: "var(--text)",
                            }}
                        />
                    </div>

                    <select
                        value={selectedQueue}
                        onChange={(e) => setSelectedQueue(e.target.value)}
                        className="text-xs font-mono px-3 py-1.5 rounded-lg border focus:outline-none"
                        style={{
                            backgroundColor: "var(--surface)",
                            borderColor: "var(--border)",
                            color: "var(--text-muted)",
                        }}
                    >
                        <option value="all">All Queues</option>
                        {availableQueues.map((q) => (
                            <option key={q} value={q}>
                                {q}
                            </option>
                        ))}
                    </select>

                    <select
                        value={selectedStatus}
                        onChange={(e) => setSelectedStatus(e.target.value)}
                        className="text-xs font-mono px-3 py-1.5 rounded-lg border focus:outline-none"
                        style={{
                            backgroundColor: "var(--surface)",
                            borderColor: "var(--border)",
                            color: "var(--text-muted)",
                        }}
                    >
                        <option value="all">All Statuses</option>
                        <option value="FAILED">FAILED</option>
                        <option value="DEAD_LETTER">DEAD LETTER</option>
                        <option value="RESOLVED">RESOLVED</option>
                    </select>

                    <button
                        onClick={loadData}
                        title="Refresh feed"
                        className="p-1.5 rounded-lg border transition hover:opacity-80"
                        style={{
                            backgroundColor: "var(--surface)",
                            borderColor: "var(--border)",
                            color: "var(--text-muted)",
                        }}
                    >
                        <RefreshCw className={`w-4 h-4 ${loading ? "animate-spin" : ""}`} />
                    </button>
                </div>
            </div>

            {/* Main Feed Container */}
            <div className="glass-panel rounded-xl overflow-hidden shadow-xs">
                {/* Table Header (Desktop Only) */}
                <div
                    className="hidden md:grid grid-cols-12 border-b text-[11px] uppercase font-mono tracking-wider py-2.5 px-4 items-center"
                    style={{ borderColor: "var(--border)", color: "var(--text-faint)", backgroundColor: "var(--surface-hover)" }}
                >
                    <div className="col-span-1 flex items-center">
                        <input
                            type="checkbox"
                            checked={filteredJobs.length > 0 && selectedJobIds.size === filteredJobs.length}
                            onChange={handleToggleSelectAll}
                            className="w-4 h-4 rounded cursor-pointer"
                        />
                    </div>
                    <div className="col-span-5 font-semibold">Issue & Error Message</div>
                    <div className="col-span-2 font-semibold">Queue</div>
                    <div className="col-span-2 font-semibold">Status</div>
                    <div className="col-span-1 font-semibold">Attempts</div>
                    <div className="col-span-1 text-right font-semibold">Age</div>
                </div>

                {/* Rows / Empty States */}
                {loading || !authReady ? (
                    <div className="p-8 text-center text-xs font-mono" style={{ color: "var(--text-muted)" }}>
                        Loading issues stream...
                    </div>
                ) : filteredJobs.length === 0 && !hasActiveFilters && totalCount === 0 ? (
                    /* The Actionable "No failures yet" Onboarding Card */
                    <div className="p-6 md:p-8 max-w-2xl mx-auto space-y-5">
                        <div className="flex items-start justify-between gap-4">
                            <div className="space-y-1">
                                <div className="flex items-center gap-2">
                                    <CheckCircle2 className="w-4 h-4 text-emerald-500" />
                                    <h2 className="text-base font-bold font-sans" style={{ color: "var(--text)" }}>
                                        No failures yet
                                    </h2>
                                </div>
                                <p className="text-xs font-mono leading-relaxed" style={{ color: "var(--text-muted)" }}>
                                    {activeProject
                                        ? `Workspace "${activeProject.name}" is ready. Wrap a BullMQ worker or send a sample failure to test the flight recorder.`
                                        : "Send a sample failure or wrap your BullMQ worker to see the flight recorder in action."}
                                </p>
                            </div>

                            <button
                                onClick={handleSendSample}
                                disabled={sendingSample}
                                className="flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-semibold text-white shadow-sm transition shrink-0 disabled:opacity-60"
                                style={{ backgroundColor: "var(--accent)" }}
                            >
                                <Send className={`w-3.5 h-3.5 ${sendingSample ? "animate-spin" : ""}`} />
                                <span>{sendingSample ? "Sending..." : "Send a sample failure"}</span>
                            </button>
                        </div>

                        <div className="space-y-1.5">
                            <label className="text-[11px] font-mono font-bold uppercase tracking-wider" style={{ color: "var(--text-faint)" }}>
                                Project API Key
                            </label>
                            <div className="flex items-center gap-2">
                                <input
                                    type="text"
                                    readOnly
                                    value={apiKey}
                                    className="w-full text-xs font-mono px-3 py-2 rounded-lg border bg-black/10 text-purple-400 font-bold focus:outline-none"
                                    style={{ borderColor: "var(--border)" }}
                                />
                                <button
                                    onClick={() => copyText(apiKey, "API Key")}
                                    className="px-3 py-2 rounded-lg border text-xs font-mono flex items-center gap-1 shrink-0 hover:opacity-80"
                                    style={{ borderColor: "var(--border)", backgroundColor: "var(--surface)" }}
                                >
                                    <Copy className="w-3.5 h-3.5" /> Copy
                                </button>
                            </div>
                        </div>

                        <div className="space-y-1.5">
                            <div className="flex items-center justify-between">
                                <label className="text-[11px] font-mono font-bold uppercase tracking-wider" style={{ color: "var(--text-faint)" }}>
                                    Quick Worker Setup
                                </label>
                                <button
                                    onClick={() => copyText(wrapSnippet, "Worker snippet")}
                                    className="flex items-center gap-1 text-xs font-mono text-purple-400 hover:underline"
                                >
                                    <Copy className="w-3.5 h-3.5" /> Copy snippet
                                </button>
                            </div>
                            <pre
                                className="p-3.5 rounded-lg border font-mono text-xs leading-relaxed overflow-x-auto"
                                style={{ backgroundColor: "var(--surface-hover)", borderColor: "var(--border)", color: "var(--text)" }}
                            >
                                {wrapSnippet}
                            </pre>
                        </div>
                    </div>
                ) : filteredJobs.length === 0 ? (
                    <div className="p-8 text-center space-y-2">
                        <AlertCircle className="w-6 h-6 mx-auto opacity-40" />
                        <p className="text-xs font-mono" style={{ color: "var(--text-muted)" }}>
                            No matching issues found
                        </p>
                        {hasActiveFilters && (
                            <button
                                onClick={() => {
                                    setSelectedQueue("all");
                                    setSelectedStatus("all");
                                    setSearchQuery("");
                                }}
                                className="text-xs font-mono text-purple-400 hover:underline"
                            >
                                Clear filters
                            </button>
                        )}
                    </div>
                ) : (
                    <div className="divide-y" style={{ borderColor: "var(--border)" }}>
                        {filteredJobs.map((job) => {
                            const isSelected = selectedJobIds.has(job.id);
                            const isDeadLetter = job.status === "DEAD_LETTER";
                            const isFailed = job.status === "FAILED";

                            return (
                                <div
                                    key={job.id}
                                    onClick={() => onSelectJob(job.id)}
                                    className="p-4 md:py-3 md:px-4 grid grid-cols-1 md:grid-cols-12 gap-2 md:gap-0 items-center cursor-pointer transition select-none"
                                    style={{
                                        backgroundColor: isSelected ? "var(--surface-hover)" : "transparent",
                                    }}
                                    onMouseEnter={(e) => {
                                        if (!isSelected) e.currentTarget.style.backgroundColor = "var(--surface-hover)";
                                    }}
                                    onMouseLeave={(e) => {
                                        if (!isSelected) e.currentTarget.style.backgroundColor = "transparent";
                                    }}
                                >
                                    <div
                                        className="hidden md:flex col-span-1 items-center w-8 h-8 cursor-pointer"
                                        onClick={(e) => handleToggleSelect(job.id, e)}
                                    >
                                        <input
                                            type="checkbox"
                                            checked={isSelected}
                                            onChange={() => {}}
                                            className="w-4 h-4 rounded cursor-pointer"
                                        />
                                    </div>

                                    <div className="col-span-1 md:col-span-5">
                                        <div className="flex items-center gap-2 mb-1">
                                            <span
                                                className="w-2 h-2 rounded-full shrink-0"
                                                style={{ backgroundColor: isFailed ? "#f43f5e" : isDeadLetter ? "#f59e0b" : "#10b981" }}
                                            />
                                            <span className="font-bold text-sm hover:underline" style={{ color: "var(--text)" }}>
                                                {job.latestAttempt?.errorName || "Fatal Crash"}
                                            </span>
                                        </div>
                                        <div className="text-xs truncate font-mono" style={{ color: "var(--text-muted)" }}>
                                            {job.latestAttempt?.errorMessage || "No error message captured"}
                                        </div>
                                        <div className="flex items-center gap-2 mt-1.5 text-[11px] font-mono">
                                            <span
                                                className="px-1.5 py-0.5 rounded text-[10px] font-bold border"
                                                style={{
                                                    backgroundColor: isFailed ? "var(--badge-red-bg)" : "var(--badge-amber-bg)",
                                                    color: isFailed ? "var(--badge-red-text)" : "var(--badge-amber-text)",
                                                    borderColor: isFailed ? "var(--badge-red-border)" : "var(--badge-amber-border)",
                                                }}
                                            >
                                                {job.status}
                                            </span>
                                            <span style={{ color: "var(--text-faint)" }}>Job ID: {job.externalJobId}</span>
                                        </div>
                                    </div>

                                    <div className="col-span-1 md:col-span-2 flex md:block items-center justify-between text-xs font-mono">
                                        <span className="md:hidden" style={{ color: "var(--text-faint)" }}>Queue:</span>
                                        <span
                                            className="px-2 py-0.5 rounded border text-[11px] font-medium"
                                            style={{
                                                backgroundColor: "var(--surface)",
                                                borderColor: "var(--border)",
                                                color: "#06b6d4",
                                            }}
                                        >
                                            {job.queueName}
                                        </span>
                                    </div>

                                    <div className="col-span-1 md:col-span-2 flex md:block items-center justify-between text-xs font-mono">
                                        <span className="md:hidden" style={{ color: "var(--text-faint)" }}>Status:</span>
                                        <span className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                                            {job.status}
                                        </span>
                                    </div>

                                    <div className="col-span-1 md:col-span-1 flex md:block items-center justify-between font-mono text-xs" style={{ color: "var(--text-muted)" }}>
                                        <span className="md:hidden" style={{ color: "var(--text-faint)" }}>Attempts:</span>
                                        <span>{job.totalAttempts} att.</span>
                                    </div>

                                    <div className="col-span-1 md:col-span-1 flex md:block items-center justify-between text-right font-mono text-xs" style={{ color: "var(--text-muted)" }}>
                                        <span className="md:hidden" style={{ color: "var(--text-faint)" }}>Updated:</span>
                                        <span>{new Date(job.updatedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span>
                                    </div>
                                </div>
                            );
                        })}
                    </div>
                )}
            </div>

            <BulkActionBar
                selectedCount={selectedJobIds.size}
                onClearSelection={() => setSelectedJobIds(new Set())}
            />
        </div>
    );
};
