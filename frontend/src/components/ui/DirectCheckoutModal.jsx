import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { api, isAuthorized } from '../../services/api.js';
import { formatAmdPrice } from '../../utils/currency.js';
import Icon from './Icon.jsx';
import { showArtworkNotification } from './ToastNotifications.jsx';

export default function DirectCheckoutModal({ isOpen, title, total, items, onClose }) {
  const [accountUser, setAccountUser] = useState(null);
  const [status, setStatus] = useState('');
  const [orderSuccess, setOrderSuccess] = useState(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  useEffect(() => {
    if (!isOpen) return undefined;
    if (!isAuthorized()) {
      setAccountUser(null);
      return undefined;
    }

    let isCurrent = true;
    api.account()
      .then(({ user }) => {
        if (isCurrent) setAccountUser(user);
      })
      .catch((error) => {
        if (!isCurrent) return;
        setAccountUser(null);
        if (error.status !== 401) setStatus(error.message);
      });

    return () => {
      isCurrent = false;
    };
  }, [isOpen]);

  if (!isOpen || typeof document === 'undefined') return null;

  const closeModal = () => {
    setOrderSuccess(null);
    setStatus('');
    onClose();
  };

  const submitOrder = async (event) => {
    event.preventDefault();
    if (isSubmitting) return;

    const formData = new FormData(event.currentTarget);
    const payload = {
      ...Object.fromEntries(formData.entries()),
      items,
      preserveCart: true,
    };

    setIsSubmitting(true);
    setStatus('');

    try {
      let isOrderCreated = false;

      if (isAuthorized()) {
        try {
          await api.createAccountOrder(payload);
          isOrderCreated = true;
        } catch (error) {
          // Expired session: continue as a guest.
          if (error.status !== 401) throw error;
        }
      }

      if (!isOrderCreated) await api.createGuestOrder(payload);

      const customerName = String(payload.name ?? '').trim() || 'հաճախորդ';
      setOrderSuccess({ name: customerName });
      showArtworkNotification('Պատվերը ստեղծվեց');
    } catch (error) {
      setStatus(error.message);
    } finally {
      setIsSubmitting(false);
    }
  };

  if (orderSuccess) {
    return createPortal(
      <div className="checkout-modal order-success-modal">
        <button className="checkout-backdrop" type="button" aria-label="Փակել պատվերի հաստատումը" onClick={closeModal} />
        <section className="order-success-dialog reveal-section is-active" role="dialog" aria-modal="true" aria-label="Պատվերը ստեղծված է">
          <button className="checkout-close" type="button" aria-label="Փակել պատվերի հաստատումը" onClick={closeModal}><Icon name="close" /></button>
          <span className="order-success-icon" aria-hidden="true"><Icon name="done" /></span>
          <h2>Պատվերը ստեղծված է</h2>
          <p>Հարգելի {orderSuccess.name}, շուտով կապ կհաստատենք ձեզ հետ։</p>
          <button className="order-success-action label-caps" type="button" onClick={closeModal}>Լավ</button>
        </section>
      </div>,
      document.body,
    );
  }

  return createPortal(
    <div className="checkout-modal direct-checkout-modal">
      <button className="checkout-backdrop" type="button" aria-label="Փակել պատվերի պատուհանը" onClick={closeModal} />
      <section className="checkout-dialog reveal-section is-active" role="dialog" aria-modal="true" aria-label="Գնել հիմա">
        <button className="checkout-close" type="button" aria-label="Փակել պատվերի պատուհանը" onClick={closeModal}><Icon name="close" /></button>
        <div className="checkout-heading">
          <h2>Գնել հիմա</h2>
          <div><p>{title}</p><strong>{formatAmdPrice(total)}</strong></div>
        </div>
        <form className="checkout-form" key={accountUser?.email ?? 'guest'} onSubmit={submitOrder}>
          <label><span className="label-caps">Անուն*</span><input name="name" required type="text" defaultValue={accountUser?.fullName ?? ''} /></label>
          <label><span className="label-caps">Հեռախոս*</span><input name="phone" required type="tel" defaultValue={accountUser?.profile?.phone ?? ''} /></label>
          <label className="is-wide"><span className="label-caps">Էլ. հասցե</span><input name="email" type="email" defaultValue={accountUser?.email ?? ''} /></label>
          <label className="is-wide"><span className="label-caps">Առաքման հասցե</span><input name="shippingAddress" type="text" defaultValue={accountUser?.profile?.defaultShippingAddress ?? ''} /></label>
          <label className="is-wide"><span className="label-caps">Լրացուցիչ նշումներ</span><textarea name="notes" rows="2" /></label>
          <button className="label-caps" type="submit" disabled={isSubmitting}>Պատվիրել</button>
          {status ? <p className="label-caps">{status}</p> : <p className="label-caps">Մեր ներկայացուցիչը կկապվի ձեզ հետ պատվերը վերջնականացնելու համար։</p>}
        </form>
      </section>
    </div>,
    document.body,
  );
}
