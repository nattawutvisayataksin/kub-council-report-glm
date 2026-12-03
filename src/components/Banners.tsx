import { useLang } from "../i18n";
import { t } from "../i18n/dict";

export function UnavailableBanner({ onRetry }: { onRetry: () => void }) {
  useLang(); // re-render เมื่อภาษาเปลี่ยน
  return (
    <div className="banner bad">
      <b>{t("bn.unavailTitle")}</b> {t("bn.unavailBody")}
      <button className="btn" style={{ marginLeft: 8 }} onClick={onRetry}>
        {t("bn.retry")}
      </button>
    </div>
  );
}

/** แถบเหลือง: คะแนนจาก logs ครบและแสดงได้ แต่การตรวจซ้ำกับ state บนเชนไม่ครบ */
export function PartialBanner({ onRetry }: { onRetry: () => void }) {
  useLang();
  return (
    <div className="banner warn">
      <b>{t("bn.partialTitle")}</b> {t("bn.partialBody")}
      <button className="btn" style={{ marginLeft: 8 }} onClick={onRetry}>
        {t("bn.retry")}
      </button>
    </div>
  );
}
