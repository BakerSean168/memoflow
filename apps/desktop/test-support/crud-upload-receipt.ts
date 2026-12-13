/** Acknowledge exactly the submitted original transactions, in queue order. */
export function acceptedUpload(init: RequestInit, count?: number): Response {
  const body = JSON.parse(String(init.body)) as { transactions: { transactionId: string }[] };
  const transactionIds = body.transactions.slice(0, count).map((tx) => tx.transactionId);
  return Response.json({ ok: true, data: { transactionIds } });
}
