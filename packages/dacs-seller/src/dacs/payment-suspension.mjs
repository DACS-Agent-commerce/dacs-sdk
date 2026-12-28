// The complete answer for a delegated payment whose CREATE is waiting for explicit resume.
const cause = 'explicit_resume_required';
export const PAYMENT_SUSPENSION = Object.freeze({
  error: 'seller_stopped',
  cause,
  message: `${cause}: this request's CREATE was withheld before any possible transmission; send`
    + ' an explicit resume once this attempt\'s lease has ended (an earlier one is answered seller_effect_pending and its proof is not used)',
});
