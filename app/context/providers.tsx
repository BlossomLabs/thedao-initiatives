import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { watchActivity } from "../lib/activity";
import { SessionProvider } from "./session";
import { EmailSignInProvider } from "./email-sign-in";
import { ProfileDialogProvider } from "./profile-dialog";
import { WalletPickerProvider } from "./wallet-picker";

export function Providers({ children }: { children: React.ReactNode }) {
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: { queries: { staleTime: 30_000, retry: 1, refetchOnWindowFocus: false } },
      }),
  );
  // Polls run only while someone is looking (lib/activity.ts).
  useEffect(() => watchActivity(queryClient), [queryClient]);
  return (
    <QueryClientProvider client={queryClient}>
      <SessionProvider>
        <EmailSignInProvider>
          <WalletPickerProvider>
            <ProfileDialogProvider>{children}</ProfileDialogProvider>
          </WalletPickerProvider>
        </EmailSignInProvider>
      </SessionProvider>
    </QueryClientProvider>
  );
}
