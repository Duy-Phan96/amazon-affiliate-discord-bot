import { UserInputError } from '../services/SetupValidation.js';

export const DEFAULT_CATEGORY_NAME = 'Standard';
export const MAX_CATEGORY_NAME_LENGTH = 40;
/** Discord select menus hold at most 25 options, so every category always stays reachable. */
export const MAX_CATEGORIES = 25;
export const MAX_PENDING_PER_CATEGORY = 100;

export function normalizeCategoryName(value: unknown): string {
  if (typeof value !== 'string') throw new UserInputError('The category must be a text name, for example "Gaming".');
  const name = value.normalize('NFC').replace(/\s+/g, ' ').trim();
  if (!name || name.length > MAX_CATEGORY_NAME_LENGTH || /\p{Cc}/u.test(name)) {
    throw new UserInputError(`A category name needs 1 to ${MAX_CATEGORY_NAME_LENGTH} characters.`);
  }
  return name;
}

/** Case-insensitive identity: "Gaming" and "gaming" are the same category. */
export function categoryKey(name: string): string {
  return name.toLowerCase();
}
