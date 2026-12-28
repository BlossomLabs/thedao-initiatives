import { Button } from "~/components/ui/Button";
import { useSiteSettings } from "~/hooks/use-site-settings";
import { openPledgeRequest } from "~/lib/support";

/** The red Pledge button of an initiative page: opens the pledge form for this initiative.
 * `card`: the small quiet one on a board card. `otherwise` shows while the form is off. */
export default function PledgeRequestLink({ initiativeId, card = false, otherwise = null }: {
  initiativeId: string;
  card?: boolean;
  otherwise?: React.ReactNode;
}) {
  const { data } = useSiteSettings();
  if (!data?.support) return otherwise;
  return (
    <Button
      variant={card ? "ghost" : "primary"}
      sm={card}
      className={card ? undefined : "mt-3 w-full"}
      onClick={() => openPledgeRequest(initiativeId)}
      aria-haspopup="dialog"
    >
      Pledge
    </Button>
  );
}
