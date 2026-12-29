import { useCallback, useEffect, useState } from "react";
import api from "../../lib/api";
import { apiError, errTone, when, TASK_LABEL } from "../../lib/format";
import Card from "../ui/Card";
import Badge from "../ui/Badge";
import Button from "../ui/Button";
import Modal from "../ui/Modal";
import { useToast } from "../ui/Toast";
import useAction from "../../lib/useAction";

const label = t => TASK_LABEL[t.name] || t.name;

export default function TasksCard({ deviceId }) {
  const toast = useToast();
  const [tasks, setTasks] = useState(null);
  const [error, setError] = useState("");
  const [target, setTarget] = useState(null);
  const [reason, setReason] = useState("");
  const [busy, run] = useAction();

  const load = useCallback(() => api.get(`/devices/${deviceId}/tasks`)
    .then(({ data }) => { setTasks(data); setError(""); })
    .catch(err => setError(apiError(err, "Could not load tasks"))), [deviceId]);
  useEffect(() => {
    load();
    const t = setInterval(load, 30000);
    return () => clearInterval(t);
  }, [load]);

  const close = () => {
    setTarget(null);
    setReason("");
  };

  const cancel = () => run(async () => {
    try {
      await api.post(`/devices/${deviceId}/tasks/${target.id}/cancel`, { reason });
      toast(`${label(target)} cancelled`, "ok");
      close();
    } catch (err) {
      toast(apiError(err, "Cancel failed"), errTone(err));
    }
    load();
  });

  // The dialog stays outside the card, because the card's style would trap it.
  return (
    <>
      <Card title="Waiting tasks">
        {error && <p className="text-sm font-semibold text-bad">{error}</p>}
        {!error && !tasks && <p className="text-sm">Loading...</p>}
        {!error && tasks?.length === 0 && <p className="text-sm text-ink-2">No tasks are waiting for this router.</p>}
        {!error && tasks?.length > 0 && (
          <ul className="grid gap-3 text-sm">
            {tasks.map(t => (
              <li key={t.id} className="flex flex-wrap items-center gap-2">
                <Badge tone={t.fault ? "bad" : t.stuck ? "warn" : "muted"}>{t.fault ? "Failing" : t.stuck ? "Stuck" : "Waiting"}</Badge>
                <span className="font-semibold">{label(t)}</span>
                <span className="text-xs text-ink-2">since {when(t.timestamp)}</span>
                <Button variant="secondary" className="ml-auto min-h-9 px-3" aria-label={`Cancel task: ${label(t)}`} onClick={() => setTarget(t)}>Cancel task</Button>
                {t.fault && <span className="w-full text-xs text-bad">{t.fault.code}: {t.fault.message}</span>}
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Modal open={!!target} onClose={close} title={`Cancel this task: ${target ? label(target) : ""}?`}
        footer={<>
          <Button variant="secondary" onClick={close}>Keep task</Button>
          <Button variant="danger" disabled={!reason.trim()} loading={busy} onClick={cancel}>Cancel task</Button>
        </>}>
        <p>The router will not run it. The action it belongs to is marked as failed.</p>
        <textarea
          className="mt-4 w-full rounded-control border border-line bg-white p-3 text-sm outline-none focus:border-plum"
          rows={3}
          maxLength={500}
          aria-label="Reason"
          placeholder="Reason (required, saved to history)"
          value={reason}
          onChange={e => setReason(e.target.value)}
        />
      </Modal>
    </>
  );
}
