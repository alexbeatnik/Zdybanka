// Поточний користувач і лічильники (спільні для всіх модулів).
import { emit } from './api.js';

let user = null;
let counters = { messages: 0, friends: 0, notifications: 0 };

export const me = () => user;
export function setMe(u) {
  user = u ? { ...user, ...u } : null;
  emit('me', user);
}

export const getCounters = () => counters;
export function setCounters(c) {
  counters = { ...counters, ...c };
  emit('counters_changed', counters);
}
