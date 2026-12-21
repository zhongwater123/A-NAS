import { PLACE_CREDIT } from "../photos/credit";
import styles from "./settings.module.css";

// PlaceCredit names where the memories' place names come from, which GeoNames' licence asks for. It
// follows the companion's credit at the foot of 概览, which every member can open.
export function PlaceCredit() {
  return (
    <p className={styles.setFootnote}>
      <strong>地名</strong> {PLACE_CREDIT}
    </p>
  );
}
