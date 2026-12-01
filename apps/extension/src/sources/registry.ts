import type {
  ChatEvidence,
  ChatSource,
  HistoryStatus,
  OriginalChat,
  Session,
} from '../state/types';

export type LocalChat = Omit<OriginalChat, 'source'> & {
  startedAt: string;
  lastEventAt: string;
  latestResponse?: ChatEvidence['latestResponse'];
};

export type LocalHistory = {
  chats: LocalChat[];
  status: string;
  availability?: HistoryStatus['availability'];
};

export type SourcePresentation = {
  label(source?: ChatSource): string;
  reference(chat: OriginalChat): string[];
};

export type OpenOriginalResult = 'opened' | 'unavailable' | { message: string };

export type ConversationSource = {
  id: ChatSource;
  label: string;
  probe(): Promise<HistoryStatus>;
  read(): Promise<LocalHistory> | LocalHistory;
  reference?(chat: OriginalChat): string[];
  open(chat: OriginalChat, session: Session): Promise<OpenOriginalResult>;
};

export type HistoriesBySource = Record<ChatSource, LocalHistory | undefined>;

export class ConversationSources implements SourcePresentation {
  private readonly sources = new Map<ChatSource, ConversationSource>();

  constructor(providers: ConversationSource[]) {
    for (const provider of providers) {
      if (this.sources.has(provider.id)) {
        throw new Error(`History source already registered: ${provider.id}`);
      }
      this.sources.set(provider.id, provider);
    }
  }

  label(source?: ChatSource): string {
    return (source && this.sources.get(source)?.label) || 'Atlas archive';
  }

  reference(chat: OriginalChat): string[] {
    return this.sources.get(chat.source)?.reference?.(chat) ?? [`Session ID: ${chat.id}`];
  }

  async probe(): Promise<Map<ChatSource, HistoryStatus>> {
    return new Map(
      await Promise.all(
        [...this.sources.values()].map(async (provider) => {
          try {
            return [provider.id, await provider.probe()] as const;
          } catch {
            return [
              provider.id,
              { availability: 'error', detail: `Could not inspect ${provider.label} history.` },
            ] as const;
          }
        }),
      ),
    );
  }

  async read(observed: ReadonlyMap<ChatSource, HistoryStatus>): Promise<HistoriesBySource> {
    return Object.fromEntries(
      await Promise.all(
        [...this.sources.values()].map(async (provider) => {
          const status = observed.get(provider.id);
          if (status?.availability !== 'available') {
            return [
              provider.id,
              {
                chats: [],
                availability: status?.availability ?? 'missing',
                status: status?.detail ?? 'History was not found.',
              },
            ];
          }
          try {
            return [provider.id, await provider.read()];
          } catch {
            return [
              provider.id,
              {
                chats: [],
                availability: 'error',
                status: `Could not read ${provider.label} history.`,
              },
            ];
          }
        }),
      ),
    );
  }

  async open(chat: OriginalChat, session: Session): Promise<OpenOriginalResult> {
    try {
      return (await this.sources.get(chat.source)?.open(chat, session)) ?? 'unavailable';
    } catch {
      return 'unavailable';
    }
  }
}
