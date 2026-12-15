import type { ApiResponse, HealthStatusData } from "../../shared/api";

export interface HealthCheckFetchResult {
  httpStatus: number;
  payload: ApiResponse<HealthStatusData>;
}

/**
 * Fetch Worker health status from same-origin /api/v1/health.
 * Parses structured JSON on both 200 (healthy) and 503 (degraded) responses.
 */
export async function fetchHealthStatus(): Promise<HealthCheckFetchResult> {
  const response = await fetch("/api/v1/health", {
    method: "GET",
    headers: {
      Accept: "application/json",
    },
  });

  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("application/json")) {
    throw new Error(`Unexpected response content-type: ${contentType || "unknown"}`);
  }

  const payload = (await response.json()) as ApiResponse<HealthStatusData>;
  return {
    httpStatus: response.status,
    payload,
  };
}
