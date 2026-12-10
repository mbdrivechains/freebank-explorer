import { ChangeDetectionStrategy, Component, OnInit } from '@angular/core';
import { Observable } from 'rxjs';
import { distinctUntilChanged, map } from 'rxjs/operators';
import { WebsocketService } from '@app/services/websocket.service';
import { SeoService } from '@app/services/seo.service';
import { StateService } from '@app/services/state.service';
import { UNIT } from '@app/app.constants';

@Component({
  selector: 'app-about',
  templateUrl: './about.component.html',
  styleUrls: ['./about.component.scss'],
  standalone: false,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AboutComponent implements OnInit {
  frontendGitCommitHash = this.stateService.env.GIT_COMMIT_HASH;
  packetJsonVersion = this.stateService.env.PACKAGE_JSON_VERSION;
  sourceUrl = this.stateService.env.SOURCE_URL || '';
  unit = UNIT;
  // easynet-4.2: ASERT's first block once the node schedules it (ecx_asert_height), else 0
  asertHeight$: Observable<number> = this.stateService.difficultyAdjustment$.pipe(
    map((da) => da?.asertHeight || 0),
    distinctUntilChanged(),
  );

  constructor(
    private websocketService: WebsocketService,
    private seoService: SeoService,
    public stateService: StateService,
  ) { }

  ngOnInit() {
    this.seoService.setTitle($localize`:@@004b222ff9ef9dd4771b777950ca1d0e4cd4348a:About`);
    this.seoService.setDescription('About easynet Explorer, the block explorer for easynet, a public test chain on eCash rules, and its AGPL-3.0 source.');
    this.websocketService.want(['blocks']);
  }
}
