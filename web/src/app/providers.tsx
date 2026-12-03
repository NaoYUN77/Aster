import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Toaster } from "sonner";
import { useThemeStore } from "@/store/theme";

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      staleTime: 10_000,
      refetchOnWindowFocus: true,
    },
  },
});

export function AppProviders({ children }: { children: ReactNode }) {
  const resolvedTheme = useThemeStore((state) => state.resolved);

  return (
    <QueryClientProvider client={queryClient}>
      {children}
      <Toaster
        position="bottom-center"
        theme={resolvedTheme}
        offset={{ bottom: 116 }}
        mobileOffset={{ bottom: "calc(env(safe-area-inset-bottom, 0px) + 162px)" }}
        closeButton
        toastOptions={{
          classNames: {
            toast:
              "!rounded-full !border !border-border !bg-popover !text-popover-foreground !shadow-xl !px-4",
            description: "!text-muted-foreground",
            closeButton: "!bg-popover !text-muted-foreground !border-border",
          },
        }}
      />
    </QueryClientProvider>
  );
}
