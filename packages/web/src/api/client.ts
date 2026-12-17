import type { JobsResponse, JobDetailResponse } from "./types";

export type SystemHealthResponse = {
    totalQueues: number;
    totalJobs: number;
    storageTiers: {
        hotTierCount: number;
        warmTierCount: number;
    };
    queues: Array<{
        name: string;
        failedJobsCount: number;
    }>;
    hourlySpikes?: Array<{
        hour: string;
        count: number;
    }>;
};

// Helper: Get JWT auth headers from localStorage
function getAuthHeaders(): HeadersInit {
    const token = typeof window !== "undefined" ? localStorage.getItem("inspector_token") : null;
    return {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        "Content-Type": "application/json",
    };
}

export async function fetchJobs(params: {
    queue?: string;
    status?: string;
    page?: number;
    limit?: number;
} = {}): Promise<JobsResponse> {
    const url = new URL("/v1/jobs", window.location.origin);
    if (params.queue && params.queue !== "all") url.searchParams.set("queue", params.queue);
    if (params.status && params.status !== "all") url.searchParams.set("status", params.status);
    if (params.page) url.searchParams.set("page", String(params.page));
    if (params.limit) url.searchParams.set("limit", String(params.limit));

    const res = await fetch(url.toString(), {
        headers: getAuthHeaders(),  
    });
    if (!res.ok) {
        throw new Error(`Failed to fetch jobs (${res.status})`);
    }
    return res.json();
}

export async function fetchJobDetail(id: string): Promise<JobDetailResponse> {
    const res = await fetch(`/v1/jobs/${id}`, {
        headers: getAuthHeaders(),  
    });
    if (!res.ok) {
        throw new Error(`Failed to fetch job detail (${res.status})`);
    }
    return res.json();
}

export async function fetchSystemHealth(): Promise<SystemHealthResponse> {
    const res = await fetch("/v1/system/health", {
        headers: getAuthHeaders(), 
    });
    if (!res.ok) throw new Error("Failed to fetch system health");
    return res.json();
}


export async function triggerRetentionSweep(): Promise<{ success: boolean; result: any }> {
    const res = await fetch("/v1/system/retention-sweep", { method: "POST" });
    if (!res.ok) throw new Error("Failed to trigger retention sweep");
    return res.json();
}

// ─── ADDED FOR ADMIN SETTINGS ───
export async function saveProjectWebhook(
    webhookUrl: string,
    projectId?: string
): Promise<{ success: boolean; projectId: string; webhookUrl: string; host: string }> {
    const res = await fetch("/v1/projects/webhook", {
        method: "POST",
        headers: getAuthHeaders(),
        body: JSON.stringify({ webhookUrl, projectId }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
        throw new Error(data.message || `Failed to save webhook URL (${res.status})`);
    }
    return data;
}

export async function sendTestWebhook(webhookUrl?: string): Promise<{ success: boolean; host: string }> {
    const res = await fetch("/v1/system/alerts/test", {
        method: "POST",
        headers: getAuthHeaders(),
        body: JSON.stringify({ webhookUrl }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
        throw new Error(data.message || "Failed to deliver test alert");
    }
    return data;
}
 
export async function fetchSystemDiagnostics(): Promise<any> {
    const res = await fetch("/v1/system/diagnostics", {
        headers: getAuthHeaders(), // <── Passes Tonny's JWT token!
    });
    if (!res.ok) throw new Error("Failed to fetch diagnostics");
    return res.json();
}
