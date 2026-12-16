import type { ReaderCaptionChoice, ReaderCaptionPickerRequest } from '../../../core/contracts';
import { t, type AppLanguage } from '../../../i18n';
import type { PickerProvider } from '../types';

const PAGE = /^(?:p(?:age)?\.?\s*|第\s*)?(\d+)\s*页?$/u;
const LABEL = /^(fig(?:ure)?\.?|table|图|表)\s*((?=[\w.-]*\d)[a-z0-9]+(?:[.-][a-z0-9]+)*)$/u;

export function createCaptionsProvider(
  request: Pick<ReaderCaptionPickerRequest, 'isCurrent' | 'load'>,
  language: AppLanguage,
): PickerProvider {
  let choices: readonly ReaderCaptionChoice[] | null = null;
  return {
    title: t('reader.sidebar.scanCaptions', language),
    placeholder: t('reader.captions.searchPlaceholder', language),
    loadingText: t('reader.sidebar.captionsLoading', language),
    confirmLabel: t('reader.captions.jump', language),
    async load() {
      const entries = await request.load();
      if (!request.isCurrent()) return [];
      choices = entries;
      return (entries ?? []).map(({ title, page }, id) => {
        const meta = t('reader.sidebar.page', language).replace('{page}', String(page));
        return {
          id,
          title,
          meta,
          search: title.normalize('NFKC').toLowerCase(),
          columns: [
            { text: title, role: 'primary' },
            { text: meta, role: 'muted', align: 'end' },
          ],
        };
      });
    },
    filterItems(items, input) {
      const query = input.normalize('NFKC').trim().toLowerCase();
      if (!query) return items;
      const page = PAGE.exec(query)?.[1];
      const label = LABEL.exec(query);
      if (page || label) {
        const number = Number(page);
        const kind = label && (label[1].startsWith('f') || label[1] === '图' ? 'figure' : 'table');
        return items.filter(({ id }) => {
          const choice = typeof id === 'number' ? choices?.[id] : undefined;
          return (
            choice &&
            (page
              ? choice.page === number
              : choice.kind === kind && choice.label.toLowerCase() === label?.[2])
          );
        });
      }
      const words = query.split(/\s+/u);
      return items.filter(({ search }) => words.every((word) => search.includes(word)));
    },
    rowText: ({ title, meta }) => `${title} · ${meta}`,
    preview: ({ title, meta }) => ({ title, body: '', meta }),
    emptyText: (query) =>
      t(
        !choices
          ? 'reader.sidebar.captionsUnavailable'
          : choices.length && query
            ? 'reader.captions.noMatches'
            : 'reader.sidebar.captionsEmpty',
        language,
      ),
  };
}
