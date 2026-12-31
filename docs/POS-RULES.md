# POS counter rules

Rules the walk-in point of sale (`/pos`) enforces on the server. The screen mirrors them, but the API decides.

## Money (unchanged)

`subtotal` = sum of unit price x quantity per line. `total` = `subtotal` minus the discount amount (never below 0). `change` = amount received minus total; a smaller amount received is refused. The receipt tax line is `round(total x POS_TAX_RATE, 2)`. Stock is deducted atomically in the same transaction; any refusal below rolls the stock back.

## Discounts

- Sent as an amount in `discount` (as before). The server derives the percent of the subtotal and stores it on the sale (`discountPercent`).
- Every discount above 0 needs `discountReason` (3 to 200 characters), else **400** `DISCOUNT_REASON_REQUIRED`.
- Each pharmacy has a cap, `posDiscountCapPercent` (default **10**), shared by all its branches. Up to the cap, any seller may discount (with a reason).
- Above the cap:
  - a **branch manager** selling may discount on their own authority (with a reason);
  - anyone else needs approval: **403** `DISCOUNT_APPROVAL_REQUIRED` (with `capPercent` and `requestedPercent`). Resend the sale with `approval: { email, password }` of the branch's manager or the pharmacy owner. The sign-in is checked on the server, never stored or logged.
- A wrong sign-in, wrong role or another branch's manager gives **403** `APPROVAL_INVALID` (same message for all, so it does not reveal which part was wrong). After 5 failed approvals in 10 minutes the seller is locked out for approvals: **429** `APPROVAL_LOCKED`.
- Recorded on the sale: `discountPercent`, `discountReason`, `discountApprovedById` (the seller when no approval was needed). Audit log: `POS_SALE` (with a `discount` block) and a dedicated `POS_DISCOUNT` entry with amount, percent, reason, approver and `selfApproved`; failed approvals are `POS_APPROVAL_FAILED`.

### Setting the cap

`GET /pos/settings` (counter staff and owner) returns `{ discountCapPercent, canEdit }`. `PUT /pos/settings` `{ discountCapPercent: 0..100 }` is for the pharmacy owner (`PHARMACY`) and branch managers only; cashiers, pharmacists and nurses get **403**. Each change is audited as `POS_SETTINGS_UPDATED` with the old and new value. A cap of 0 means every discount needs approval.

## Prescription-only (Rx) items

If any line is a medicine with `requiresPrescription`, the sale needs one of:

1. `prescriptionId` of an **APPROVED** prescription of this branch (existing check; `rxBasis = PRESCRIPTION`), or
2. `pharmacistConfirmed: true` sent by a **pharmacist** or **branch manager** (`rxBasis = PHARMACIST`), or
3. `pharmacistConfirmed: true` plus `approval` sign-in of a pharmacist or branch manager of this branch, for a cashier or nurse at the counter.

Otherwise **400** `RX_REQUIRED` with the medicine names in `items`. `rxBasis` and `rxConfirmedById` are stored on the sale and appear in the `POS_SALE` audit entry. Over-the-counter sales are unchanged. This is the same rule the patient order flow already applies (`Prescription required for ...`), which the POS did not enforce before.

## Hospital front desk: insurance coverage

`POST /hospitals/:id/patients` accepts `insuranceCoverage` (percent the insurer pays) only from a hospital administrator. A receptionist may record the insurer, policy and member number the patient presents; sending a coverage above 0 gives **403** `INSURANCE_COVERAGE_ADMIN_ONLY`. Coverage can otherwise only be set by `PATCH /insurance/patients/:patientId/coverage` (super admin, after verification).

## Migration

`20270101100000_pos_discount_cap_and_rx_confirmation`: additive columns only (`pharmacies.posDiscountCapPercent` default 10; `pos_sales` discount and Rx fields, all nullable). Apply with `prisma migrate deploy`.
