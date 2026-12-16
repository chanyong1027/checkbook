// 978 + 실행 번호 2자리 + 반복 번호 7자리 + ISBN-13 체크 숫자.
export function loadTestIsbn(run, iteration) {
  const base = '978' + run + String(iteration % 10000000).padStart(7, '0');
  const sum = [...base].reduce((total, digit, index) => total + Number(digit) * (index % 2 === 0 ? 1 : 3), 0);
  return base + String((10 - sum % 10) % 10);
}
