type Props = {
  title: string;
  amount: string;
  tone: "income" | "spending" | "neutral";
  note?: string | null;
};

const toneClass = {
  income: "text-primary",
  spending: "text-tertiary",
  neutral: "text-on-surface",
} as const;

function TransactionStats({ title, amount, tone, note }: Props) {
  return (
    <div className="bg-surface-container-low p-6 rounded-2xl flex flex-col justify-between min-h-36 gap-2">
      <span className="text-xs font-bold uppercase tracking-widest text-on-surface-variant opacity-70">
        {title}
      </span>
      <p className={`text-3xl font-display font-bold ${toneClass[tone]}`}>
        {amount}
      </p>
      {note && <p className="text-xs text-on-surface-variant">{note}</p>}
    </div>
  );
}

export default TransactionStats;
