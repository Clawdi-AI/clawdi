import { quoteTaxRowsClasses as styles } from "@clawdi/shared/ui";
import { quoteTaxCopy as copy, type QuoteTaxSummary } from "@clawdi/shared/view";
import { WebText, WebView } from "@/components/ui/web-layout";

/** Web's price and tax split of a quoted amount. Renders nothing without tax. */
export function QuoteTaxRows({ tax }: { tax: QuoteTaxSummary | null }) {
	if (!tax) return null;
	return (
		<WebView recipe={styles.root}>
			{(["subtotal", "tax"] as const).map((key) => (
				<WebView key={key} recipe={styles.row} accessible>
					<WebText recipe={styles.label}>{copy[key]}</WebText>
					<WebText recipe={styles.amount}>{tax[key]}</WebText>
				</WebView>
			))}
		</WebView>
	);
}
