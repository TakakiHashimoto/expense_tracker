-- 1. Add classification columns
ALTER TABLE public.transactions
  ADD COLUMN auto_transaction_kind text
    NOT NULL DEFAULT 'unknown',
  ADD COLUMN transaction_kind_override text;

-- 2. Add constraints
ALTER TABLE public.transactions
  ADD CONSTRAINT transactions_auto_kind_check
  CHECK (
    auto_transaction_kind IN (
      'income',
      'expense',
      'transfer',
      'refund',
      'unknown'
    )
  ),
  ADD CONSTRAINT transactions_kind_override_check
  CHECK (
    transaction_kind_override IN (
      'income',
      'expense',
      'transfer',
      'refund',
      'unknown'
    )
  );

-- 3. Backfill existing transactions
UPDATE public.transactions
SET auto_transaction_kind =
  CASE
    WHEN amount = 0
      OR amount = 'NaN'::numeric
    THEN 'unknown'

    WHEN
      upper(btrim(raw_category ->> 'primary'))
        = 'LOAN_PAYMENTS'
      AND
      upper(btrim(raw_category ->> 'detailed'))
        = 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT'
      AND
      upper(btrim(raw_category ->> 'confidence_level'))
        IN ('HIGH', 'VERY_HIGH')
    THEN 'transfer'

    WHEN
      upper(btrim(raw_category ->> 'primary')) = 'INCOME'
      AND amount > 0
    THEN 'income'

    WHEN
      upper(btrim(raw_category ->> 'primary')) IN (
        'FOOD_AND_DRINK',
        'TRANSPORTATION',
        'ENTERTAINMENT',
        'GENERAL_MERCHANDISE',
        'GENERAL_SERVICES',
        'GOVERNMENT_AND_NON_PROFIT',
        'HOME_IMPROVEMENT',
        'MEDICAL',
        'PERSONAL_CARE',
        'RENT_AND_UTILITIES',
        'TRAVEL',
        'BANK_FEES'
      )
      AND amount < 0
    THEN 'expense'

    ELSE 'unknown'
  END;