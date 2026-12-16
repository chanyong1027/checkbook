// 앱 시계와 호스트 시계가 흐른 시간을 비교한다. 속도가 다르면 초당 시작 수와 지연이 함께 틀어진다.
// 12-15 측정 12개에서 앱이 3.5~3.8% 빠르게 갔는데 시도 개수 검사로는 드러나지 않았다.
export function clockRatio(appSeconds, hostSeconds) {
  const ratio = appSeconds / hostSeconds;
  // 짧은 실행은 지표를 읽는 시간만으로도 1%를 넘을 수 있어 0.1초까지 둔다.
  if (!(Math.abs(appSeconds - hostSeconds) <= Math.max(0.1, hostSeconds * 0.01))) {
    throw new Error(`시계 속도 차이: 앱 ${appSeconds.toFixed(2)}초, 호스트 ${hostSeconds.toFixed(2)}초`);
  }
  return Number(ratio.toFixed(4));
}
