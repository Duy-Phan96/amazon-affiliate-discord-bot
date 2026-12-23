export interface ChannelChoice {
  id: string;
  name: string;
  category?: string;
  /** Position of the parent category; channels without one come first, as in Discord. */
  categoryPosition?: number;
  position: number;
  /** The bot cannot publish here yet. */
  locked?: boolean;
}

export interface ChannelChoicePage {
  items: ChannelChoice[];
  page: number;
  totalPages: number;
  totalItems: number;
}

export function paginateChannelChoices(input: ChannelChoice[], requestedPage: number | undefined, pageSize = 20, focusId?: string | null): ChannelChoicePage {
  const sorted = [...input].sort((a, b) => (a.categoryPosition ?? -1) - (b.categoryPosition ?? -1) || a.position - b.position || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  const totalPages = Math.max(1, Math.ceil(sorted.length / pageSize));
  // Without a requested page, open the one that contains the focused channel.
  const wanted = requestedPage ?? Math.floor(Math.max(0, sorted.findIndex(channel => channel.id === focusId)) / pageSize);
  const page = Math.min(Math.max(0, wanted), totalPages - 1);
  return {
    items: sorted.slice(page * pageSize, page * pageSize + pageSize),
    page,
    totalPages,
    totalItems: sorted.length,
  };
}
