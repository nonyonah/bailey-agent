/**
 * What the two processors actually answered, captured from their sandboxes on
 * 2026-12-04. Property names and nesting are verbatim; anything the rail never
 * reads was dropped. The paid verifications are the captured shape with the
 * status the processor uses for a completed charge, since a real payment is the
 * only way to see one and nothing here may move money.
 */

/** The captured charge, with the amount swapped for what a test asked for. */
export function paystackCharge(amount = 500000) {
  return {
  status: 200,
  body: {
    status: true,
    message: 'Charge attempted',
    data: {
      reference: 'p4a-1796389436739',
      status: 'pending_bank_transfer',
      display_text: 'Please make a transfer to the account specified',
      account_name: 'PAYSTACK CHECKOUT',
      account_number: '1231051389',
      bank: { slug: 'test-bank', name: 'Test Bank', id: 24 },
      account_expires_at: '2026-12-04T13:33:56.000Z',
      amount,
    },
  },
  };
}

export const PAYSTACK_CHARGE = paystackCharge();

export function paystackVerify(status: string, amount = 500000) {
  return {
    status: 200,
    body: {
      status: true,
      message: 'Verification successful',
      data: {
        status,
        reference: 'p4a-1796389436739',
        amount,
        currency: 'NGN',
        channel: 'bank_transfer',
        gateway_response: status === 'success' ? 'Approved by Financial Institution' : 'Please make a transfer to the account specified',
        paid_at: status === 'success' ? '2026-12-04T13:41:02.000Z' : null,
      },
    },
  };
}

export const PAYSTACK_REFUSED = {
  status: 400,
  body: {
    status: false,
    message: '"account_expires_at" date field is required and should be null or greater than current date',
    type: 'validation_error',
    code: 'missing_params',
  },
};

export function flutterwaveCharge(amount = '5000.00') {
  return {
  status: 200,
  body: {
    status: 'success',
    message: 'Charge initiated',
    meta: {
      authorization: {
        transfer_reference: 'MockFLWRef-1796389452802',
        transfer_account: '0067100155',
        transfer_bank: 'Mock Bank',
        account_expiration: '2026-12-04 2:04:12 PM',
        transfer_note: 'Mock note',
        transfer_amount: amount,
        mode: 'banktransfer',
      },
    },
  },
  };
}

export const FLUTTERWAVE_CHARGE = flutterwaveCharge();

export function flutterwaveVerify(status: string, amount = 5000) {
  return {
    status: 200,
    body: {
      status: 'success',
      message: 'Transaction fetched successfully',
      data: { id: 7210345, tx_ref: 'railsverify-1', flw_ref: 'MockFLWRef-1', amount, currency: 'NGN', status },
    },
  };
}

/** What the sandbox says while nobody has paid: the reference is not a transaction yet. */
export const FLUTTERWAVE_NOT_FOUND = {
  status: 400,
  body: { status: 'error', message: 'No transaction was found for this id', data: null },
};

export interface RecordedCall {
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

/** An HTTP stand-in that replays captured responses in order and records what was asked. */
export function stubHttp(responses: Array<{ status: number; body: unknown }>, calls: RecordedCall[] = []) {
  let index = 0;
  const http = async (url: string, headers: Record<string, string>, body?: unknown) => {
    calls.push({ url, headers, body });
    const chosen = responses[Math.min(index, responses.length - 1)];
    index += 1;
    const payload = chosen ?? { status: 500, body: null };
    return { status: payload.status, body: payload.body, text: JSON.stringify(payload.body ?? '') };
  };
  return { http, calls };
}

export const TEST_ENV = {
  PAYSTACK_SECRET_KEY: 'sk_test_0000000000000000000000000000000000000000',
  FLUTTERWAVE_SECRET_KEY: 'FLWSECK_TEST-0000000000000000-X',
};
