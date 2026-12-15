import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { ApiErrorBody, ApiErrorCode, ApiSuccess } from "../../shared/api";

export class AppHttpError extends Error {
  public readonly status: ContentfulStatusCode;
  public readonly code: ApiErrorCode;

  constructor(
    status: ContentfulStatusCode,
    code: ApiErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "AppHttpError";
    this.status = status;
    this.code = code;
  }
}

export function successEnvelope<T>(data: T, requestId: string): ApiSuccess<T> {
  return {
    ok: true,
    data,
    requestId,
  };
}

export function errorEnvelope(
  code: ApiErrorCode,
  message: string,
  requestId: string,
): ApiErrorBody {
  return {
    ok: false,
    error: {
      code,
      message,
      requestId,
    },
  };
}

export function jsonErrorResponse(
  c: Context,
  status: ContentfulStatusCode,
  code: ApiErrorCode,
  message: string,
  requestId: string,
): Response {
  return c.json(errorEnvelope(code, message, requestId), status);
}
