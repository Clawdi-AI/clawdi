import { quoteTaxRowsClasses as styles } from "@clawdi/shared/ui";
import { quoteTaxCopy as copy, type QuoteTaxSummary } from "@clawdi/shared/view";

/** How a quoted amount splits into price and tax. Renders nothing without tax. */
export function QuoteTaxRows({ tax }: { tax: QuoteTaxSummary | null }) {
	if (!tax) return null;
	return (
		<dl data-hosted="true" data-testid="quote-tax-rows" className={styles.root}>
			<div className={styles.row}>
				<dt className={styles.label}>{copy.subtotal}</dt>
				<dd className={styles.amount}>{tax.subtotal}</dd>
			</div>
			<div className={styles.row}>
				<dt className={styles.label}>{copy.tax}</dt>
				<dd className={styles.amount}>{tax.tax}</dd>
			</div>
		</dl>
	);
}
