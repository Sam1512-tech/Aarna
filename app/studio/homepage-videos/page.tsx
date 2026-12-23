import type { Metadata } from "next";
import { AdminLoadError, AdminPageHeader } from "@/components/admin/admin-primitives";
import { getAdminHomepageVideoSlots } from "@/lib/actions/admin/homepage-video-slots";
import { loadFailed } from "@/lib/admin/load";
import { HomepageVideosView } from "./homepage-videos-view";

export const metadata: Metadata = { title: "Admin · homepage videos" };

export default async function AdminHomepageVideosPage() {
  const slots = await getAdminHomepageVideoSlots().catch(loadFailed("the homepage videos"));

  return (
    <div>
      <AdminPageHeader
        eyebrow="Homepage"
        title="Homepage videos"
        intro={`The "made to live in" section — two videos side by side (stacked on mobile). Either side left blank shows a placeholder instead of dead space.`}
      />
      {slots ? (
        <HomepageVideosView left={slots.left} right={slots.right} />
      ) : (
        // Never the empty form: saving it would wipe the videos that are there.
        <div className="mt-6">
          <AdminLoadError what="the homepage videos" />
        </div>
      )}
    </div>
  );
}
