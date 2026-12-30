import type {
  AiProviderKind, CloudProvider,
  AuditActorContext,
  NoteId,
  TaskPublicId,
  ProjectId,
  WorkspaceId,
} from "@prood/domain";

export interface LlmChatMessage {
  readonly role: "system" | "user" | "assistant";
  readonly content: string;
}

export interface LlmChatCompletionRequest {
  readonly cloudProvider?: CloudProvider;
  readonly providerKind: AiProviderKind;
  readonly baseUrl: string;
  readonly apiKey: string | null;
  readonly model: string;
  readonly messages: readonly LlmChatMessage[];
  readonly timeoutMs: number;
  readonly maxTokens?: number;
  readonly temperature?: number;
  readonly responseFormatJson?: boolean;
  readonly userTag?: string;
}

export interface LlmChatCompletionResult {
  readonly content: string;
  readonly model: string;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
  readonly estimatedCostMicros: number;
}

export interface LlmGatewayPort {
  allowsCloudHost?(provider: CloudProvider): boolean;
  listCloudModels?(provider: CloudProvider, key: string): Promise<string[]>;
  validateBaseUrl?(baseUrl: string): Promise<void>;
  completeChat(
    request: LlmChatCompletionRequest,
  ): Promise<LlmChatCompletionResult>;
}

export interface AiSecretCipherPort {
  encrypt(plaintext: string, aad?: string): Promise<string>;
  decrypt(ciphertext: string, aad?: string): Promise<string>;
}

export interface AiCreatedNoteSummary {
  readonly id: NoteId;
  readonly title: string;
  readonly projectId: ProjectId | null;
}

export interface AiSourceIds {
  readonly taskIds: readonly TaskPublicId[];
  readonly noteIds: readonly NoteId[];
}

export interface AiNoteCreatorPort {
  createPlainTextNote(input: {
    readonly actor: AuditActorContext;
    readonly workspaceId: WorkspaceId;
    readonly projectId: ProjectId | null;
    readonly title: string;
    readonly paragraphs: readonly string[];
    readonly sources: AiSourceIds;
  }): Promise<
    | { readonly ok: true; readonly note: AiCreatedNoteSummary }
    | {
        readonly ok: false;
        readonly status: 400 | 401 | 403 | 404 | 409 | 413;
        readonly code: string;
        readonly messageKey: string;
      }
  >;
}
