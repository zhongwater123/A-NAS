// Existing component suites exercise the v3 controls independently of
// the current routes. Keep this fixture out of the product entry point.

import { useNav } from "../../app/nav";
import { useWorks } from "../../app/works";
import { VenusShell } from "../../VideoCutPanel";
import { CutPage } from "./LegacyCutPage";

export function VideoCutPanel({ poll = 30 }: { poll?: number }) {
  return <VenusShell Home={ProjectPicker} Film={CutPage} poll={poll} />;
}

function ProjectPicker() {
  const works = useWorks();
  const nav = useNav();
  return (
    <>
      {works.data?.map((work) => (
        <button key={work.id} type="button" onClick={() => nav.openWork(work.id)}>
          {work.name}
        </button>
      ))}
    </>
  );
}
