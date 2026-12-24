# Using Bailey to buy something

A short walkthrough for the person, not for the operator. It covers what to
expect, what Bailey will ask for, and what it will never ask for.

## What you need first

1. **A card in the vault.** Bailey sends one link; you add the card on Agentcard's
   page, with your passkey. Bailey never sees the number, and neither does anyone
   who reads the chat.
2. **A Chowdeck account, if you are ordering food or groceries in Nigeria.** Bailey
   sends one link; you sign in yourself and approve. That connection lasts 30 days
   and refreshes itself.
3. **Where you want it delivered.** A street and area, not just a city — stores
   price against a real address.

## Ordering in Nigeria (Chowdeck)

> **You:** two packs of AA batteries and a bag of rice from Spar Enugu

Bailey searches, shows you what it found with prices, and asks which ones and how
many. You answer in your own words. Then:

1. **Bailey quotes the basket.** You see the items, the delivery fee and the total.
2. **You approve.** Bailey sends one link; you approve that exact total with your
   passkey. Nothing is charged before this.
3. **Bailey places the order** from your own Chowdeck account. The Chowdeck app
   asks for your PIN to release the money — that prompt is expected, and it is
   yours to answer.
4. **You get the order PIN.** The rider asks for it at the door. Bailey gives it to
   you in the same message as the confirmation.

If your Chowdeck wallet is empty and you keep no card there, Bailey says so and
tells you to add a card or top up in the app. It will not pretend the order went
through.

## Ordering from a US or international store

> **You:** a pair of running shoes, size 44, under $80

Bailey searches through opencommerce, which covers Amazon, Walmart, Target, Best
Buy and millions of other stores, and shows you the products with their prices and
links. You pick one, answer the address question, and approve the cart.

The store charges your vault card directly. You keep your card's points and your
right to dispute the charge, exactly as if you had bought it yourself.

## Booking a flight

> **You:** a one-way flight from Lagos to London on 12 January, morning if possible

Flights come through the same door. Before Bailey quotes a seat it asks who is
flying — the name, date of birth, gender, email and phone the airline asks for —
and those details are what the booking carries. A flight in the cart is **not
reserved**: no seat is booked until you approve the payment, and the airline holds
the fare's price for a limited time from the pick. Bailey tells you when that hold
ends.

The fare is for the flight, not a seat map: opencommerce does not offer a choice
of seat, so Bailey cannot ask which row you prefer — the airline assigns one.
You approve the exact fare, and the booking is made. Cancelling is a separate,
explicit step: Bailey quotes the refund first, and only cancels after you agree to
that amount in a later message.

## Repeat buys

> **You:** buy the same rice again every month, without asking me each time

Repeat buys are **your permission to give, and no one else's**. Bailey asks for a
grant and sends you one link; the grant exists only after you approve its exact
terms with your passkey: the item, the shop, the most one order may cost, how many
orders it covers, and the date it ends. Your agent can ask for a grant and use it,
but it cannot approve one, and neither can a store or anyone holding an API key.

While a grant is active, your agent can place a repeat order inside those terms
without sending you another approval link. Anything outside them — another item,
a higher price, one order too many, or after the end date — is refused and needs
your approval again. You can revoke a grant at any time, and the card vault's own
rules still apply to every charge.

## What Bailey will never do

- Ask for your card number, CVV, PIN or a one-time code in chat.
- Approve a purchase for you, or approve a total you have not seen.
- Grant itself permission to repeat a purchase, or widen a grant you gave.
- Say an order is placed before the store says it is.
- Spend more than the ceiling you approved, or more than your limits allow.

## When something goes wrong

- **The total changed.** Bailey asks again rather than paying the new number.
- **The store wants you on its page.** You get a link; the purchase waits for you.
- **The card was declined.** Bailey says so plainly and does not retry blindly.
- **You changed your mind.** Ask Bailey to clear the cart before it quotes again,
  so the old basket is not priced into the new one.

## Your limits

Ask Bailey for your limits and it sends a page of sliders: what a single shopping
order may cost, what a stock buy and a week of them may spend, and what a transfer
may move. Every number on the page is shown in one currency — naira or dollars,
your pick — at the day's rate, and the same currency is what Bailey reads back to
you. The limits themselves stay in the unit each is enforced in. Those numbers are
yours; the operator's ceiling sits above them and cannot be raised from the page.
