import http from 'k6/http';
import { sleep, check } from 'k6';

export const options = {
  vus: 1,
  duration: '10s',
};

const patientMessages = [
  "My insurance denied my MRI.",
  "They said I owe money after insurance paid.",
];

function randomFrom(array) {
  return array[Math.floor(Math.random() * array.length)];
}

export default function () {
 const url = 'https://medical-bill-navigator-patient-backend.vercel.app/api/chat';
  const message = randomFrom(patientMessages);

  const payload = JSON.stringify({
    messages: [{ role: "user", content: message }]
  });

  const params = {
    headers: { 'Content-Type': 'application/json' }
  };

  const res = http.post(url, payload, params);

  check(res, {
    'status is 200': (r) => r.status === 200,
  });

  sleep(1);
}
