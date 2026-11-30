package com.checkbook.elibrary.domain;

/**
 * 전자도서관 사이트에 요청을 보내는 길(결정 notes/decisions/2026-11-29-전자도서관-서울중계-설계-결정카드.md).
 * 운영 서버에서 닿지 않는 일부 사이트만 국내 요청 경로(AWS Lambda 서울, infra/domestic-route)를 거친다
 */
public enum FetchRoute {
    /** 운영 서버에서 사이트로 바로 */
    DIRECT,
    /** 국내 요청 경로를 거쳐서. 교보 사이트만(경로가 받는 주소가 교보 검색 경로뿐이다) */
    RELAY
}
