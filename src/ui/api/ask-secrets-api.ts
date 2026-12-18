import { authApi } from "@/main-axios";

// shape-tray-secrets: a secret answered in the tray is written straight onto
// the agent's machine (routes/ask-secrets.ts); only where it landed comes
// back, and only that goes into the answer. The value is never logged here.

export interface AskSecretDelivery {
  hostId: number;
  identityName: string;
  askId: string;
  questionIndex: number;
  questionCount: number;
  value: string;
}

/** Why a secret couldn't be written, in words for the line under the compose box. */
export class AskSecretError extends Error {
  constructor(readonly status: number | null, message: string) {
    super(message);
    this.name = "AskSecretError";
  }
}

/** Writes the secret; resolves to the path the agent is told. */
export async function deliverAskSecret(req: AskSecretDelivery): Promise<string> {
  try {
    const response = await authApi.post("/ask-secrets", req);
    const where = response.data?.path;
    if (typeof where !== "string" || where === "") throw new AskSecretError(null, "no location came back");
    return where;
  } catch (error) {
    if (error instanceof AskSecretError) throw error;
    const e = error as { response?: { status?: number; data?: { error?: unknown } } };
    const status = e.response?.status ?? null;
    const said = e.response?.data?.error;
    throw new AskSecretError(status, typeof said === "string" && said ? said : status === null ? "the app couldn't be reached" : "the write failed");
  }
}
