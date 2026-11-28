import { useState } from 'react';
import { MessageSquare, Star } from 'lucide-react';
import { api, type Take } from './types';
import { Modal } from './ui';

export function TakeReview({ take, refresh, notice }: { take: Take; refresh: () => Promise<void>; notice: (message: string) => void }) {
  const [show, setShow] = useState(false);
  const [notes, setNotes] = useState('');
  const [rating, setRating] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  return <>
    <button className="secondary review-button" onClick={() => {
      setNotes(take.info.review?.notes || ''); setRating(take.info.review?.rating || 0); setError(''); setShow(true);
    }}><MessageSquare size={15} /> Take notes {take.info.review?.rating ? <><Star size={13} /> {take.info.review.rating}</> : null}</button>
    {show && <Modal title="Take notes and rating" close={() => !busy && setShow(false)}>
      <form className="modal-form" onSubmit={async event => {
        event.preventDefault();
        setBusy(true); setError('');
        try {
          await api(`/takes/${take.id}/review`, { notes, rating }, 'PATCH');
          await refresh(); setShow(false); notice('Take review saved');
        } catch (cause) { setError((cause as Error).message); }
        finally { setBusy(false); }
      }}>
        <label className="stack-label review-fields">Rating<select aria-label="Rating" value={rating} onChange={event => setRating(+event.target.value)}>
          <option value="0">Unrated</option>{[1, 2, 3, 4, 5].map(value => <option key={value} value={value}>{value} out of 5</option>)}
        </select></label>
        <label className="stack-label">Notes<textarea className="paper" maxLength={2000} value={notes} onChange={event => setNotes(event.target.value)} /></label>
        {error && <p className="error" role="alert">{error}</p>}
        <div className="modal-actions"><button className="primary" disabled={busy}>Save review</button></div>
      </form>
    </Modal>}
  </>;
}
