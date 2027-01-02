# Crypto checkout

People can buy mana with crypto on `/checkout`. [Unifold](https://docs.unifold.io) takes the payment in most tokens and networks, turns it into USDC and sends it to Manifold's own wallet on Base.

## How it works

1. The buyer picks an amount, or their personal offer, and presses "Buy with crypto".
2. `create-crypto-order` saves a row in `crypto_orders`, then sets the payment up at Unifold. The page opens Unifold's payment window with it.
3. Unifold calls `/unifold-webhook` when money moves. The call is only a hint: we ask Unifold where the payment stands, and check its amount, token, network and wallet against our order.
4. A payment that is at most 1% short adds the mana, once. The payment id is unique in `crypto_payment_intents`, and that row is saved in the same transaction as the mana.
5. Every 10 minutes the `recover-crypto-orders` job checks the open orders, so a lost webhook only delays the mana. Canceled and paid orders, and orders waiting for a person, are checked for 3 more days, in case money still comes.

The payment window can say "Payment complete" before the mana is there. The page waits for our own API.

## Turning it on and off

| Switch                     | Where                   | What it does                                                            |
| -------------------------- | ----------------------- | ----------------------------------------------------------------------- |
| `CRYPTO_PURCHASES_ENABLED` | `common/src/economy.ts` | While it is `false`, only admins can buy. Deploy the API, then the web. |
| Crypto toggle              | `/admin`                | Stops new orders at once.                                               |

Neither stops a payment that is already on its way: that buyer still gets their mana. Keep the webhook, the job and the secrets in place until no order is open.

## Setting it up

Unifold's checkout has no test mode, so dev takes real money too. Use one Unifold project for dev and one for prod. For each one:

1. **Keys.** In the Unifold project, open API Keys. Both keys should have "live" in them.
2. **Webhook.** Add an endpoint with the URL `https://api.manifold.markets/unifold-webhook` (dev: `https://api.dev.manifold.markets/unifold-webhook`) and the events `payment_intent.processing` and `payment_intent.succeeded`. Copy its signing secret.
3. **Countries.** Under Country Restrictions, block the places listed in `common/src/crypto-checkout.ts`. Keep the two lists the same.
4. **Domain.** For prod, add Manifold's web address under Settings, Domains, so no other site can use the publishable key.
5. **Secrets.** Save these, then deploy. They are read when a service starts.

| Name                       | Where                 | What it is                                   |
| -------------------------- | --------------------- | -------------------------------------------- |
| `UNIFOLD_SECRET_KEY`       | Google Secret Manager | Creates and reads payments                   |
| `UNIFOLD_WEBHOOK_SECRET`   | Google Secret Manager | Proves that a webhook call came from Unifold |
| `CRYPTO_RECEIVING_ADDRESS` | Google Secret Manager | Manifold's wallet on Base                    |
| `NEXT_PUBLIC_UNIFOLD_KEY`  | Vercel                | Publishable key, safe in the browser         |

If one is missing, crypto checkout says it is unavailable and everything else keeps working.

The recovery job runs in the main scheduler.

## When an order needs a person

Staff get one email for each new problem, with the order, the user and the Unifold payment id. First look the payment up in the Unifold dashboard and check the wallet, so you know what really arrived.

| The email says                                                             | What happened                                                                                                    | What to do                                                                                           |
| -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `Only $18 of $25 has arrived`                                              | The buyer sent too little, and nothing more for an hour. If the rest still comes, the order completes by itself. | Ask the buyer. If they won't send the rest, add mana by hand for what arrived, or refund it.         |
| `… and the payment is canceled` (or `expired`)                             | The same, but this payment can't take any more money.                                                            | Add mana by hand, or refund.                                                                         |
| `… but Unifold calls it paid`                                              | Unifold says it is paid, but too little arrived.                                                                 | Trust the wallet. Add mana by hand for what arrived.                                                 |
| `At least $5 more has arrived since this order was settled at $10`         | The buyer paid again after the order got its mana or was refunded.                                               | Add mana by hand, or refund.                                                                         |
| `It is paid in full now, but its mana could not be added`                  | The rest came, but saving the mana fails. It is tried every 10 minutes for 3 days.                               | Look at the error in the logs. Add mana by hand if it keeps failing.                                 |
| `Payment does not match: …`                                                | The payment isn't the one we asked for.                                                                          | Don't add mana until you know why.                                                                   |
| `The amount received is not a number: …` or `Unexpected payment status: …` | We don't understand Unifold's answer.                                                                            | Ask Unifold.                                                                                         |
| `This payment is already in crypto_payment_intents, …`                     | Someone changed the records by hand.                                                                             | Compare the order with the payment's row in `crypto_payment_intents` and the user's balance history. |
| `Crypto payment without an order`                                          | Unifold told us about a payment we never saved.                                                                  | Look the payment up in Unifold. Its metadata has the order and the user.                             |

An order's `settled_units` is how much of its money is dealt with. The code adds mana only while it is 0, and only a person adds more after that. Both scripts below set it to all that arrived, and stop if either number has changed since the email.

If the amount we saved is wrong, as it is after `Payment does not match`, first set the order's `amount_received_units` to what is in the wallet ($1 is 1000000).

On dev these emails are only written to the log.

### Add mana by hand

Fill in the order and the three numbers, and run it in the Supabase SQL editor. It adds the mana for all the money that isn't dealt with yet, so a second run does nothing but fail.

Give the plain rate, 100 mana for $1, and work out any bonus yourself. Don't give an offer's price this way: the offer stays open, and the buyer could use it again.

```sql
do $$
declare
  the_order_id uuid := 'ORDER_ID';
  received numeric := 18.50; -- "Received" in the email: all that arrived for this order
  settled numeric := 0; -- "Dealt with before" in the email, or 0 if it isn't there
  mana integer := 1850; -- what to add now
  o crypto_orders;
begin
  select * into strict o from crypto_orders where id = the_order_id for update;
  if o.settled_units >= o.amount_received_units then
    raise exception 'All of this money is already dealt with';
  end if;
  if o.amount_received_units <> round(received * 1000000)
    or o.settled_units <> round(settled * 1000000) then
    raise exception 'The order has received $% now, and $% of it is dealt with',
      o.amount_received_units / 1000000.0, o.settled_units / 1000000.0;
  end if;

  insert into crypto_payment_intents (intent_id, user_id, usdc_amount, mana_amount, provider)
  values (
    o.payment_id || case when o.settled_units > 0 then '-' || o.amount_received_units else '' end,
    o.user_id, (o.amount_received_units - o.settled_units) / 1000000.0, mana, 'unifold');

  update users
  set balance = balance + mana,
      total_deposits = total_deposits + mana,
      data = '{"bonusEligibility": "eligible"}'::jsonb || data || '{"purchasedMana": true}'::jsonb
  where id = o.user_id;

  insert into txns (amount, token, category, from_id, from_type, to_id, to_type, data)
  values (mana, 'M$', 'MANA_PURCHASE', 'EXTERNAL', 'BANK', o.user_id, 'USER',
    jsonb_build_object(
      'description', 'Deposit for mana purchase via crypto',
      'data', jsonb_build_object(
        'type', 'crypto',
        'unifoldPaymentId', o.payment_id,
        'cryptoOrderId', o.id,
        'paidInCents', round((o.amount_received_units - o.settled_units) / 10000.0))));

  update crypto_orders
  set status = 'credited',
      settled_units = amount_received_units,
      alerted_time = now(),
      credited_time = coalesce(credited_time, now()),
      updated_time = now()
  where id = o.id;
end $$;
```

### Refund

Mana sales are final, so a refund is an exception, and it is done by hand.

1. Ask the buyer for an address and have them confirm it.
2. If mana was added for the money, take it back first, with a transaction that shows in the user's balance history.
3. If not, fill this in and run it before you send anything, so that no mana is added for the money later. If it returns no row, more money has come or it was already dealt with: stop and look again.

   ```sql
   update crypto_orders
   set
     status = case
       when status = 'credited' then status
       else 'canceled'
     end,
     settled_units = amount_received_units,
     staff_note = 'Refund started, not sent yet: $18.50 to 0x...',
     alerted_time = now (),
     updated_time = now ()
   where
     id = 'ORDER_ID'
     and amount_received_units = round(18.50 * 1000000) -- "Received" in the email
     and settled_units = round(0 * 1000000) -- "Dealt with before", or 0
     and settled_units < amount_received_units returning id;
   ```

4. Send the USDC from our wallet. Then change the order's `staff_note` to say it was sent, with the transaction's hash.

## Where the code is

| File                                                         | What it does                      |
| ------------------------------------------------------------ | --------------------------------- |
| `common/src/crypto-checkout.ts`                              | Amounts, bonuses, blocked places  |
| `backend/api/src/create-crypto-order.ts`                     | Starts an order                   |
| `backend/api/src/unifold-webhook.ts`                         | Handles Unifold's notices         |
| `backend/shared/src/crypto-checkout/`                        | Checks payments and adds the mana |
| `backend/scheduler/src/jobs/recover-crypto-orders.ts`        | Checks open orders, emails staff  |
| `backend/supabase/crypto_orders.sql`                         | The orders table                  |
| `web/pages/checkout.tsx`, `web/hooks/use-crypto-checkout.ts` | The page                          |

The old `daimo` endpoint and webhook take no new payments. They go once the new checkout has run for two weeks. Until then, leave the Daimo secrets in place: the API won't start without them.
