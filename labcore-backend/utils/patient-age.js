'use strict';
// v8.9.35 patient age units. DOB remains canonical for exact age-days;
// age-as-entered is retained so staff can see/edit Days/Weeks/Months/Years.
const UNITS = ['days','weeks','months','years'];
const MAX = { days: 47450, weeks: 6778, months: 1560, years: 130 };
function parseDateOnly(v) {
  const m = String(v || '').slice(0,10).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const d = new Date(Date.UTC(+m[1], +m[2]-1, +m[3]));
  return d.getUTCFullYear()===+m[1] && d.getUTCMonth()===+m[2]-1 && d.getUTCDate()===+m[3] ? d : null;
}
function fmt(d){ return d.toISOString().slice(0,10); }
function todayUtc(now=new Date()){ return new Date(Date.UTC(now.getUTCFullYear(),now.getUTCMonth(),now.getUTCDate())); }
function subtract(value, unit, now=new Date()) {
  const d = todayUtc(now);
  if (unit==='days') d.setUTCDate(d.getUTCDate()-value);
  else if (unit==='weeks') d.setUTCDate(d.getUTCDate()-value*7);
  else if (unit==='months' || unit==='years') {
    const months = unit==='years' ? value*12 : value;
    const day=d.getUTCDate(); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth()-months);
    const last=new Date(Date.UTC(d.getUTCFullYear(),d.getUTCMonth()+1,0)).getUTCDate();
    d.setUTCDate(Math.min(day,last));
  }
  return fmt(d);
}
function validateAgeInput(input, now=new Date()) {
  const hasAge = input && input.ageValue !== undefined && input.ageValue !== null && String(input.ageValue).trim() !== '';
  const unitRaw = input && (input.ageUnit || input.age_unit);
  if (hasAge || unitRaw) {
    const value = Number(input.ageValue);
    const unit = String(unitRaw || 'years').toLowerCase();
    if (!UNITS.includes(unit)) return { error:'Choose age unit: Days, Weeks, Months or Years.' };
    if (!Number.isInteger(value) || value < 0 || value > MAX[unit]) return { error:'Enter a valid age in '+unit+'.' };
    return { dob: subtract(value,unit,now), ageValue:value, ageUnit:unit, ageRecordedAt:now.toISOString(), dobEstimated:true };
  }
  if (input && input.dob) {
    const dob=String(input.dob).slice(0,10), parsed=parseDateOnly(dob);
    if (!parsed) return { error:'Enter a valid date of birth.' };
    if (parsed > todayUtc(now)) return { error:'Date of birth cannot be in the future.' };
    if (ageDays(dob,now) > MAX.days) return { error:'Date of birth gives an age over 130 years.' };
    return { dob, ageValue:null, ageUnit:null, ageRecordedAt:null, dobEstimated:false };
  }
  return { error:'Enter either age with its unit or date of birth.' };
}
function ageDays(dob, now=new Date()) {
  const b=parseDateOnly(dob); if(!b) return null;
  const days=Math.floor((todayUtc(now)-b)/86400000);
  return days < 0 ? null : days;
}
function calendarAge(dob, now=new Date()) {
  const b=parseDateOnly(dob); if(!b) return null;
  const t=todayUtc(now); let years=t.getUTCFullYear()-b.getUTCFullYear();
  let months=t.getUTCMonth()-b.getUTCMonth(); let days=t.getUTCDate()-b.getUTCDate();
  if(days<0){ months--; days+=new Date(Date.UTC(t.getUTCFullYear(),t.getUTCMonth(),0)).getUTCDate(); }
  if(months<0){ years--; months+=12; }
  return {years,months,days,totalDays:ageDays(dob,now)};
}
function displayAge(dob, now=new Date()) {
  const a=calendarAge(dob,now); if(!a) return '—';
  const plural=(n,u)=>n+' '+u+(n===1?'':'s');
  if(a.totalDays<14) return plural(a.totalDays,'day');
  if(a.totalDays<60) return plural(Math.floor(a.totalDays/7),'week');
  if(a.years<2) return plural(a.years*12+a.months,'month');
  return plural(a.years,'year');
}
function enrich(patient, now=new Date()) {
  if(!patient) return patient;
  patient.ageDays=ageDays(patient.dob,now);
  patient.ageDisplay=displayAge(patient.dob,now);
  patient.age = patient.ageDisplay;
  return patient;
}
module.exports={UNITS,MAX,parseDateOnly,subtract,validateAgeInput,ageDays,calendarAge,displayAge,enrich};
