/// Shared `@Transform` helpers for request DTOs.
///
/// A console clears an address by sending an empty field, not by omitting it,
/// so every DTO that takes an optional address has to agree on what blank
/// means. Normalising to null here keeps that decision in one place: a stored
/// address is either a real one or nothing, never ''.

export const blankToNull = ({ value }: { value: unknown }) => {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
};

export const trimmed = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;
