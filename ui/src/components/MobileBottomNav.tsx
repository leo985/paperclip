import { uiText } from "@/i18n/interface";
import { Link, useLocation } from "@/lib/router";
import { CircleCheck, SquarePen, Eye, Network, Inbox } from "lucide-react";
import { SIDEBAR_SCROLL_RESET_STATE } from "../lib/navigation-scroll";
import { cn } from "../lib/utils";

export function MobileBottomNav({ visible }: { visible: boolean }) {
  const location = useLocation();
  const params = new URLSearchParams(location.search);
  const mobileHome = /\/m\/?$/.test(location.pathname);
  const following = params.get("tab") === "following";
  const items = [
    { to: "/m", label: "待我处理", icon: Inbox, active: mobileHome && !following },
    { to: "/m?tab=following", label: "我的关注", icon: Eye, active: mobileHome && following },
    { to: "/issues", label: uiText("Tasks"), icon: CircleCheck, active: /\/issues(?:\/|$)/.test(location.pathname) },
    { to: "/jira-intake", label: "接入工单", icon: SquarePen, active: location.pathname.endsWith("/jira-intake") },
    { to: "/seats", label: "席位", icon: Network, active: location.pathname.endsWith("/seats") },
  ];
  return (
    <nav
      className={cn(
        "fixed bottom-0 left-0 right-0 z-30 bg-border/50 transition-transform duration-200 ease-out dark:bg-muted md:hidden pb-(--sz-safe-bottom)",
        visible ? "translate-y-0" : "translate-y-full",
      )}
      aria-label={uiText("Mobile navigation")}
    >
      <div className="grid h-16 grid-cols-5 px-1">
        {items.map(({ to, label, icon: Icon, active }) => (
          <Link key={to} to={to} state={SIDEBAR_SCROLL_RESET_STATE}
            aria-current={active ? "page" : undefined}
            className={cn(
              "flex min-w-0 flex-col items-center justify-center gap-1 rounded-md text-(length:--text-nano) font-medium transition-colors",
              active ? "text-foreground" : "text-muted-foreground hover:text-foreground",
            )}>
            <Icon className={cn("h-(--sz-18px) w-(--sz-18px)", active && "stroke-(length:--sw-2_3)")} />
            <span className="truncate">{label}</span>
          </Link>
        ))}
      </div>
    </nav>
  );
}
