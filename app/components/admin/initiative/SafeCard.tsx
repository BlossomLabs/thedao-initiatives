import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { sendTransaction, waitForTransactionReceipt } from "wagmi/actions";
import { useWallet, useWalletStore } from "~/context/wallet";
import { RefreshCw } from "lucide-react";
import GovernedBy from "~/components/terms/GovernedBy";
import { Button } from "~/components/ui/Button";
import { Field, Input } from "~/components/ui/Field";
import Status from "~/components/ui/Status";
import Identity from "~/components/wallet/Identity";
import { sessionKey, useSession } from "~/context/session";
import { useAdminApi } from "~/hooks/use-admin-api";
import { api, ApiError, errorMessage } from "~/lib/api";
import type {
  AdminInitiativePage,
  SafeCheck,
  SafeConfirmResult,
  SafeDeployParams,
  SafeSigners,
  SafeSyncState,
} from "~/lib/api-types";
import { walletErrorMessage } from "~/lib/donate";
import { dt, shortAddr } from "~/lib/format";
import type { Msg } from "./run";

/** The deploy flow shared by the Approve button and the Safe card. */
export function useSafeDeploy(id: string, onChange: () => void) {
  const adminApi = useAdminApi();
  const wallet = useWalletStore();
  const [status, setStatus] = useState<Msg>(null);
  const [busy, setBusy] = useState(false);
  const base = `/api/admin/initiatives/${id}`;

  /**
   * Make sure the initiative's Safe exists and is bound, deploying it from the
   * admin's wallet if not. The server binds on code at the predicted CREATE2
   * address (a Safe wallet or a sped-up tx mines under another hash), so the
   * browser watches its own receipt for a revert and then asks the server
   * until the Safe is there. Resolves to the address; throws on failure.
   */
  const ensureDeployed = async (): Promise<string> => {
    setStatus(null);
    setBusy(true);
    try {
      const p = await api<SafeDeployParams>(`${base}/safe-deploy-params`);
      if (!p.enabled) throw new Error(p.reason);
      if (!p.deployed) {
        setStatus({
          kind: "wait",
          text:
            `Confirm the Safe deploy in your wallet (${p.threshold}-of-${p.signers.length} via the canonical factory, to ${p.address}).`,
        });
        const { config } = await wallet.load();
        const hash = await sendTransaction(config, {
          to: p.factory as `0x${string}`,
          data: p.calldata as `0x${string}`,
          chainId: 1,
        });
        setStatus({ kind: "wait", text: `Sent ${shortAddr(hash)}. Waiting for it to be mined…` });
        const receipt = await waitForTransactionReceipt(config, { hash, chainId: 1 });
        if (receipt.status !== "success") {
          throw new Error("The deploy transaction reverted; nothing was deployed.");
        }
      }
      for (let attempt = 0;; attempt++) {
        const res = await adminApi<SafeConfirmResult>(`${base}/safe-confirm`, { json: {} })
          .catch((e) => ({ status: "error", detail: errorMessage(e) } as SafeConfirmResult));
        if (res.status === "ok") {
          setStatus({ kind: "ok", text: `Safe ${res.address} verified: ${res.detail}` });
          onChange();
          return res.address!;
        }
        if (res.status !== "pending" || attempt >= 20) throw new Error(res.detail);
        setStatus({ kind: "wait", text: "Waiting for the Safe to show up on-chain…" });
        await new Promise((resolve) => setTimeout(resolve, 3000));
      }
    } catch (e) {
      setStatus({ kind: "err", text: "Safe not deployed: " + walletErrorMessage(e) });
      throw e;
    } finally {
      setBusy(false);
    }
  };

  return { ensureDeployed, status, busy };
}

const ADDRESS_BOX =
  "mono mt-2.5 block rounded-[10px] border border-edge bg-black/15 px-3 py-2 text-[11.5px] [overflow-wrap:anywhere]";

const checkSafe = (id: string, address: string) =>
  api<SafeCheck>(`/api/admin/initiatives/${id}/safe-facts?address=${encodeURIComponent(address)}`);

/** When a raise's file names another Safe than this one. */
function OtherThanNamed({ named, address }: { named: string; address: string }) {
  if (!named || named.toLowerCase() === address.toLowerCase()) return null;
  return (
    <Status kind="err" className="mt-2.5 [overflow-wrap:anywhere]">
      The raise names another Safe: {named}.
    </Status>
  );
}

/** Each signer by name and by address: a name alone is no proof of whose wallet it is. */
function Signers({ owners, label = "Signers" }: { owners: string[]; label?: string }) {
  return (
    <ul className="m-0 mt-2.5 flex list-none flex-col gap-2 p-0" aria-label={label}>
      {owners.map((o) => (
        <li key={o}>
          <Identity address={o} size={18} nameClassName="text-[13px]" />
          <span className="mono block text-[10.5px] text-muted [overflow-wrap:anywhere]">{o}</span>
        </li>
      ))}
    </ul>
  );
}

/** The signers a refused restore answers with: the Safe has others now than the stored ones. */
export function changedSigners(e: unknown): SafeSigners | null {
  if (!(e instanceof ApiError) || e.status !== 409) return null;
  return (e.body as { safe?: SafeSigners } | null)?.safe ?? null;
}

/** An archived initiative's Safe changed its signers: it comes back once an admin confirms
 * the ones it has now. */
export function ConfirmSigners({ safe, onConfirm }: { safe: SafeSigners; onConfirm: () => void }) {
  return (
    <div className="mt-3.5">
      <p className="m-0 flex flex-wrap items-center gap-2">
        <span className="chip">{safe.threshold} of {safe.owners.length}</span>
        <span className="small dim">Safe v{safe.version}</span>
      </p>
      <Signers owners={safe.owners} label="Signers now" />
      <Button variant="primary" sm className="mt-3 w-full" onClick={onConfirm}>
        Confirm these signers and re-approve
      </Button>
    </div>
  );
}

/** The existing Safe this initiative uses, against what it is on-chain now. */
function ChosenSafe(
  { id, address, safe }: {
    id: string;
    address: string;
    safe: NonNullable<AdminInitiativePage["safe"]>;
  },
) {
  const { session } = useSession();
  const live = useQuery({
    queryKey: ["admin", "safe-facts", id, address, sessionKey(session)],
    queryFn: ({ signal }) => api<SafeCheck>(`/api/admin/initiatives/${id}/safe-facts`, { signal }),
  });
  const signers = (s: { threshold: number; owners: string[] }) =>
    [s.threshold, ...s.owners.map((o) => o.toLowerCase()).sort()].join();
  // A refused Safe may come without its signers: then only the reason says something.
  const changed = live.data && live.data.facts.owners.length > 0 &&
    signers(live.data.facts) !== signers(safe);
  return (
    <>
      <p className="m-0 flex flex-wrap items-center gap-2">
        <span className="chip st-approved">{safe.threshold} of {safe.owners.length}</span>
        <span className="small dim">existing Safe v{safe.version}</span>
      </p>
      {changed && (
        <Status kind="err" className="mt-2.5">
          The signers changed on-chain since this Safe was added.
        </Status>
      )}
      {live.data?.problem && <Status kind="err" className="mt-2.5">{live.data.problem}</Status>}
      {live.error && <Status kind="err" className="mt-2.5">{errorMessage(live.error)}</Status>}
    </>
  );
}

/** Choose a Safe that already exists: look at what is on-chain, then confirm it. */
function UseExistingSafe(
  { id, named, replacing, onChange }: {
    id: string;
    /** The one a raise's file names; "" for none. */
    named: string;
    replacing: boolean;
    onChange: () => void;
  },
) {
  const adminApi = useAdminApi();
  // Once a Safe is bound the named one is no longer filled in.
  const proposed = replacing ? "" : named;
  const [open, setOpen] = useState(Boolean(proposed));
  const [address, setAddress] = useState(proposed);
  const [found, setFound] = useState<SafeCheck | null>(null);
  const [busy, setBusy] = useState<"check" | "confirm" | null>(null);
  const [error, setError] = useState("");
  const title = replacing ? "Use another Safe" : "Use an existing Safe";
  const fieldId = `safe-address-${id}`;
  if (!open) {
    return (
      <Button variant="ghost" sm className="mt-3 w-full" onClick={() => setOpen(true)}>
        {title}
      </Button>
    );
  }
  const run = async (what: "check" | "confirm", fn: () => Promise<void>) => {
    setBusy(what);
    setError("");
    try {
      await fn();
    } catch (e) {
      // Whatever failed, what was shown is no longer enough to confirm.
      setFound(null);
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };
  const confirm = ({ facts }: SafeCheck) =>
    run("confirm", async () => {
      await adminApi(`/api/admin/initiatives/${id}/safe`, {
        json: { address: facts.address, threshold: facts.threshold, owners: facts.owners },
      });
      setFound(null);
      setAddress("");
      setOpen(false);
      onChange();
    });
  return (
    <>
      <form
        className="mt-3.5 border-t border-edge pt-3.5"
        onSubmit={(e) => {
          e.preventDefault();
          void run("check", async () => setFound(await checkSafe(id, address.trim())));
        }}
      >
        <Field label={title} htmlFor={fieldId}>
          <Input
            id={fieldId}
            className="mono text-[12.5px]"
            placeholder="0x…"
            autoComplete="off"
            spellCheck={false}
            value={address}
            disabled={busy !== null}
            onChange={(e) => {
              setAddress(e.target.value);
              setFound(null);
              setError("");
            }}
          />
        </Field>
        <Button
          type="submit"
          variant="ghost"
          sm
          className="mt-3 w-full"
          loading={busy === "check"}
          disabled={busy !== null || !address.trim()}
        >
          Check the Safe
        </Button>
      </form>
      {found?.problem && <Status kind="err" className="mt-3">{found.problem}</Status>}
      {found && !found.problem && (
        <div className="mt-3.5">
          <p className="m-0 flex flex-wrap items-center gap-2">
            <span className="chip">{found.facts.threshold} of {found.facts.owners.length}</span>
            <span className="small dim">Safe v{found.facts.version}</span>
          </p>
          <a
            className={ADDRESS_BOX}
            href={`https://etherscan.io/address/${found.facts.address}`}
            target="_blank"
            rel="noopener"
          >
            {found.facts.address}
          </a>
          <OtherThanNamed named={named} address={found.facts.address} />
          <Signers owners={found.facts.owners} />
          <p className="m-0 mt-3 small dim">
            Donations go straight to this address. What it already has counts as raised, and past
            transfers to it show as donations.
          </p>
          <Button
            variant="primary"
            sm
            className="mt-3 w-full"
            loading={busy === "confirm"}
            disabled={busy !== null}
            onClick={() => void confirm(found)}
          >
            Confirm
          </Button>
        </div>
      )}
      {error && <Status kind="err" className="mt-3">{error}</Status>}
    </>
  );
}

export default function SafeCard(
  { page, safe, onChange }: {
    page: AdminInitiativePage;
    safe: ReturnType<typeof useSafeDeploy>;
    onChange: () => void;
  },
) {
  const adminApi = useAdminApi();
  const { session } = useSession();
  const r = page.initiative;
  const { isConnected } = useWallet();
  const [status, setStatus] = useState<Msg>(null);
  const [busy, setBusy] = useState(false);
  const [syncState, setSyncState] = useState<SafeSyncState | null>(page.safeSync);
  useEffect(() => setSyncState(page.safeSync), [page.safeSync]);
  const proposed = page.proposedSafe ?? "";
  // Unbound: is the Safe already at its CREATE2 address (a deploy the browser
  // lost track of, or one made from another environment)? Then it is linked,
  // not deployed again: the factory would only revert at an occupied address.
  const params = useQuery({
    queryKey: ["admin", "safe-deploy-params", r.id, sessionKey(session)],
    queryFn: ({ signal }) =>
      api<SafeDeployParams>(`/api/admin/initiatives/${r.id}/safe-deploy-params`, { signal }),
    enabled: !r.safeAddress && !proposed && page.signers.ok,
  });
  const existing = !r.safeAddress && params.data?.enabled && params.data.deployed
    ? params.data.address
    : null;

  const link = async () => {
    setBusy(true);
    setStatus(null);
    try {
      const res = await adminApi<SafeConfirmResult>(`/api/admin/initiatives/${r.id}/safe-confirm`, {
        json: {},
      }).catch((e) => ({ status: "error", detail: errorMessage(e) } as SafeConfirmResult));
      if (res.status !== "ok") throw new Error(res.detail);
      setStatus({ kind: "ok", text: `Safe ${res.address} linked: ${res.detail}` });
      onChange();
    } catch (e) {
      setStatus({ kind: "err", text: errorMessage(e) });
    } finally {
      setBusy(false);
    }
  };

  const sync = async () => {
    setBusy(true);
    try {
      const res = await api<{ safeSync: SafeSyncState }>(
        `/api/admin/initiatives/${r.id}/sync-donations`,
        { method: "POST" },
      );
      setSyncState(res.safeSync);
      setStatus(
        res.safeSync.ok
          ? { kind: "ok", text: "Synced with the Safe Transaction Service." }
          : { kind: "err", text: res.safeSync.error },
      );
      onChange();
    } catch (e) {
      setStatus({ kind: "err", text: errorMessage(e) });
    } finally {
      setBusy(false);
    }
  };

  let body: React.ReactNode;
  if (r.safeAddress) {
    body = (
      <>
        {page.safe
          ? <ChosenSafe id={r.id} address={r.safeAddress} safe={page.safe} />
          : (
            <p className="m-0 flex flex-wrap items-center gap-2">
              <span className="chip st-approved">
                {page.signers.threshold}-of-{page.signers.list.length}
              </span>
              <span className="small text-dao-green">deployed and verified</span>
            </p>
          )}
        <a
          className={ADDRESS_BOX}
          href={`https://eth.blockscout.com/address/${r.safeAddress}`}
          target="_blank"
          rel="noopener"
        >
          {r.safeAddress}
        </a>
        {page.safe && <OtherThanNamed named={proposed} address={r.safeAddress} />}
        {page.safe && <Signers owners={page.safe.owners} />}
        <GovernedBy className="mt-1.5" />
        <p className="m-0 mt-2.5 small dim">
          Indexer sync: {syncState
            ? (syncState.ok
              ? `${syncState.backfilled ? "up to date" : "backfilling"}, last run ${
                dt(syncState.at)
              }`
              : `error: ${syncState.error}`)
            : "never run"}
        </p>
        <Button sm variant="ghost" className="mt-3 w-full" loading={busy} onClick={sync}>
          <RefreshCw className="size-3.5" />Sync donations now
        </Button>
      </>
    );
  } else if (proposed) {
    body = (
      <p className="m-0 small dim">
        This raise names a Safe of its own. It can be approved once its Safe is confirmed.
      </p>
    );
  } else if (!page.signers.ok) {
    body = (
      <p className="m-0 small">
        Safe deployment is disabled: <b>{page.signers.detail}</b>.
      </p>
    );
  } else if (existing) {
    body = (
      <>
        <p className="m-0 small dim">
          A Safe already exists at this initiative's address but is not linked yet. Linking checks
          on-chain that it is a {page.signers.threshold}-of-{page.signers.list.length}{" "}
          Safe owned by the operational signers on the canonical singleton before binding it.
        </p>
        <span className={ADDRESS_BOX}>{existing}</span>
        <Button variant="ghost" sm className="mt-3 w-full" loading={busy} onClick={link}>
          Link the Safe
        </Button>
      </>
    );
  } else {
    body = (
      <>
        <p className="m-0 small dim">
          Approving deploys a {page.signers.threshold}-of-{page.signers.list.length}{" "}
          Safe owned by the operational signers: one transaction from your wallet via the canonical
          factory, verified on-chain before the initiative goes live. Or deploy it ahead of time:
        </p>
        <Button
          variant="ghost"
          sm
          className="mt-3 w-full"
          loading={safe.busy}
          disabled={!isConnected}
          onClick={() => void safe.ensureDeployed().catch(() => {})}
        >
          {isConnected ? "Deploy Safe now" : "Connect a wallet to deploy"}
        </Button>
      </>
    );
  }
  const shown = safe.status ?? status;
  return (
    <div className="panel">
      <span className="k">Donation Safe</span>
      {body}
      {r.status === "pending" && (
        <UseExistingSafe
          key={`${r.id}:${r.safeAddress}`}
          id={r.id}
          named={proposed}
          replacing={Boolean(r.safeAddress)}
          onChange={onChange}
        />
      )}
      {shown && <Status kind={shown.kind} className="mt-3">{shown.text}</Status>}
    </div>
  );
}
