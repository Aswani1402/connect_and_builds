// PostgreSQL stores created_at as naive UTC and deadlines as timestamptz.
// Keep microseconds and explicit offsets, including PostgreSQL's short +00.
function timestamp(value: string | Date | null | undefined): string | null {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  const iso = value.replace(" ", "T").replace(/([+-]\d{2})$/, "$1:00");
  return /(?:Z|[+-]\d{2}:\d{2})$/i.test(iso) ? iso : iso + "Z";
}

export function collectionFields(rfq: {
  created_at?: string | Date;
  collection_deadline?: string | Date | null;
  collection_original_deadline?: string | Date | null;
} | null) {
  return {
    collection_started_at: rfq?.collection_deadline ? timestamp(rfq.created_at) : null,
    collection_deadline: timestamp(rfq?.collection_deadline),
    collection_original_deadline: timestamp(rfq?.collection_original_deadline),
  };
}
